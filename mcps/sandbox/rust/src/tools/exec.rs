//! `sandbox_exec` 原生 Rust 实现与共享受控执行核心（供 `sandbox_batch` 复用）。
//!
//! 关键约束：
//! - 严格校验 `code` 与 `command` 互斥（空串/纯空白视作未提供），所有业务错误走 `ToolCallOutput::business_error`（不打 `isError: true`）；
//! - 全部受控执行强制经本二进制 `--job-runner` 启动 Win32 Job Object 内存硬上限隔离（绝不降级裸进程）；
//! - 绑定 `call_ctx.cancelled` 到 `AdmissionController::acquire_cancellable` 与运行态取消（写 control-file 宽限 4.8s 后强杀）；
//! - 异步并行排空 stdout/stderr 防止匿名管道缓冲区死锁，完整接入 `output::deliver_output` 自适应交付与 1.20.7 风格输出。

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::watch;

use crate::admission::{
    AdmissionController, AdmissionDecision, AdmissionError, AdmissionMode, LeaseRequest,
};
use crate::app::AppContext;
use crate::config::{
    read_env_u64, SandboxConfig, DEFAULT_TOOL_MEMORY_MB, MIN_PROCESS_TREE_MEMORY_MB,
};
use crate::env;
use crate::mcp::ToolCallOutput;
use crate::output::{self, DeliveredOutput, DeliveryMode};
use crate::tools::ToolCallContext;
use crate::win_job;

const DEFAULT_EXEC_TIMEOUT_MS: u64 = 30_000;
const DEFAULT_TAIL_LINES: usize = 20;
const CANCEL_GRACE_MS: u64 = 4_800;
const PIPE_READ_CAP_BYTES: usize = 64 * 1024 * 1024;
const PIPE_DRAIN_TIMEOUT_MS: u64 = 3_000;

static CD_PREFIX_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"(?is)^(?:cd(?:\s+/d)?|pushd)\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&\s*(.+)$"#)
        .expect("valid cd prefix regex")
});

static CJS_HINT_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"\b(?:require\s*\(|module\.exports\b|exports\.|__dirname\b|__filename\b)")
        .expect("valid cjs hint regex")
});

static ESM_HINT_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?m)^\s*(?:import\s+[\w*{]|export\s+(?:default\b|const\b|let\b|var\b|function\b|class\b|async\b|\{))")
        .expect("valid esm hint regex")
});

/// 单次受控执行的已校验参数（`exec` 与 `batch` 共用）。
#[derive(Debug, Clone)]
pub struct ExecParams {
    pub media: bool,
    pub code: Option<String>,
    pub command: Option<String>,
    pub language: Option<String>,
    pub cwd: Option<String>,
    pub env: Option<String>,
    pub timeout_ms: u64,
    pub max_memory_mb: u64,
    pub memory_request_mb: Option<u64>,
    pub max_output: Option<usize>,
    pub output_mode: String,
    pub delivery_mode: DeliveryMode,
    pub tail_lines: usize,
    pub max_lines: Option<usize>,
    pub admission_budget_ms: u64,
    pub retry_attempt: u32,
    pub gpu: bool,
    pub max_vram_mb: Option<u64>,
    pub response_byte_budget: Option<usize>,
    pub media_share_count: usize,
}

/// Runner 子进程内部观测的子阶段耗时（全部已包含在顶层 `processRunMs + stopWaitMs` 内，切勿与顶层串联字段重复相加）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecRunnerTiming {
    pub child_pid: Option<u32>,
    pub entered_at_ms: Option<u64>,
    pub child_resumed_at_ms: Option<u64>,
    pub to_child_resume_ms: Option<u64>,
    pub child_run_ms: Option<u64>,
    pub cleanup_ms: Option<u64>,
}

/// 单次受控执行的脱敏分段计时（全单调时钟，未到达或未独立观测的阶段诚实置 `None`）。
///
/// 边界声明：
/// - 顶层 8 个串联阶段（`dispatchMs` → `preflightMs` → `admissionWaitMs` → `prepareMs` → `runnerSpawnMs`
///   → `processRunMs` → `stopWaitMs` → `outputCollectMs`）严格按时间顺序首尾相接、互不重叠，均包含于 `totalMs` 内；
/// - `totalMs` 覆盖从收到完整请求帧到管道排空/输出交付组装就绪的全程；
/// - `stopWaitMs` 仅记录父进程主动发停机信号（超时/取消）到 runner 真正停止的等待；Windows Job Object 内部自触发 OOM 清理归入 `processRunMs` 并可由 `runnerDetail.cleanupMs` 观察；
/// - `runnerDetail` 为 runner 内部子观测（已包含于 `processRunMs + stopWaitMs` 内），不与顶层相加；
/// - `interpreterStartupSeparable` 恒为 `false`：无侵入前提下解释器启动与脚本首行执行不可拆分。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecTiming {
    pub trace_id: String,
    pub received_at_ms: u64,
    pub runner_spawned_at_ms: Option<u64>,
    pub ready_at_ms: u64,
    pub dispatch_ms: Option<u64>,
    pub preflight_ms: Option<u64>,
    pub admission_wait_ms: Option<u64>,
    pub prepare_ms: Option<u64>,
    pub runner_spawn_ms: Option<u64>,
    pub process_run_ms: Option<u64>,
    pub stop_wait_ms: Option<u64>,
    pub output_collect_ms: Option<u64>,
    pub total_ms: u64,
    pub runner_detail: Option<ExecRunnerTiming>,
    pub interpreter_startup_separable: bool,
}

impl ExecTiming {
    pub fn new_trace_id() -> String {
        let simple = uuid::Uuid::new_v4().simple().to_string();
        format!("exec-{}", &simple[..12])
    }
}

/// 单次受控执行结果（同时承载正常输出、非零退出、超时/OOM/取消、接纳拒绝与启动前错误）。
#[derive(Debug, Clone)]
pub struct ExecOutcome {
    pub media: crate::media::Media,
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub memory_limit_hit: bool,
    pub cancelled: bool,
    pub killed: bool,
    pub kill_reason: Option<String>,
    pub peak_memory_mb: Option<f64>,
    pub command_started: bool,
    pub may_have_started: bool,
    pub duration_ms: u64,
    pub queue_wait_ms: u64,
    pub error_type: Option<String>,
    pub error_message: Option<String>,
    pub retry_after_ms: Option<u64>,
    pub admission_decision: Option<AdmissionDecision>,
    pub admission_diagnostic: Option<String>,
    pub admission_structured: Option<Value>,
    pub delivery: Option<DeliveredOutput>,
    pub timing: Option<ExecTiming>,
}

impl ExecOutcome {
    pub(crate) fn start_note(&self) -> &'static str {
        if self.command_started {
            "命令已启动"
        } else if self.may_have_started {
            "命令可能已启动，请核实结果，勿自动重试"
        } else {
            "命令未启动"
        }
    }

    pub fn pre_start_error(
        code: impl Into<String>,
        message: impl Into<String>,
        queue_wait_ms: u64,
    ) -> Self {
        Self {
            media: Default::default(),
            ok: false,
            exit_code: None,
            timed_out: false,
            memory_limit_hit: false,
            cancelled: false,
            killed: false,
            kill_reason: None,
            peak_memory_mb: None,
            command_started: false,
            may_have_started: false,
            duration_ms: 0,
            queue_wait_ms,
            error_type: Some(code.into()),
            error_message: Some(message.into()),
            retry_after_ms: None,
            admission_decision: None,
            admission_diagnostic: None,
            admission_structured: None,
            delivery: None,
            timing: None,
        }
    }

    pub fn with_timing(mut self, timing: ExecTiming) -> Self {
        self.timing = Some(timing);
        self
    }

    pub fn cancelled_before_start(queue_wait_ms: u64) -> Self {
        Self {
            media: Default::default(),
            ok: false,
            exit_code: None,
            timed_out: false,
            memory_limit_hit: false,
            cancelled: true,
            killed: true,
            kill_reason: Some("cancelled".to_string()),
            peak_memory_mb: None,
            command_started: false,
            may_have_started: false,
            duration_ms: 0,
            queue_wait_ms,
            error_type: Some("cancelled_before_start".to_string()),
            error_message: Some("执行已取消，进程未启动".to_string()),
            retry_after_ms: None,
            admission_decision: None,
            admission_diagnostic: None,
            admission_structured: None,
            delivery: None,
            timing: None,
        }
    }

    pub fn from_admission_error(admission: &AdmissionController, err: &AdmissionError) -> Self {
        let (diag, structured) = format_admission_error(admission, err);
        Self {
            media: Default::default(),
            ok: false,
            exit_code: None,
            timed_out: false,
            memory_limit_hit: false,
            cancelled: err.code == "admission_aborted",
            killed: false,
            kill_reason: None,
            peak_memory_mb: None,
            command_started: false,
            may_have_started: false,
            duration_ms: 0,
            queue_wait_ms: err.queue_wait_ms,
            error_type: Some(err.code.clone()),
            error_message: Some(err.message.clone()),
            retry_after_ms: Some(err.retry_after_ms),
            admission_decision: Some(err.admission_decision.clone()),
            admission_diagnostic: Some(diag),
            admission_structured: Some(structured),
            delivery: None,
            timing: None,
        }
    }

    pub fn peak_memory_rounded(&self) -> Option<u64> {
        self.peak_memory_mb
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| v.round() as u64)
    }

    fn is_clean_inline_success(&self) -> bool {
        self.ok
            && self.exit_code == Some(0)
            && !self.timed_out
            && !self.memory_limit_hit
            && !self.cancelled
            && !self.killed
            && self.kill_reason.is_none()
            && self.command_started
            && self.error_type.is_none()
            && self.admission_decision.is_none()
            && self.retry_after_ms.is_none()
            && self.delivery.as_ref().is_some_and(|d| {
                d.mode == DeliveryMode::Inline
                    && d.complete
                    && d.artifact.is_none()
                    && d.reasons.is_empty()
            })
    }

    pub fn to_structured_json(&self) -> Value {
        if let Some(ref sc) = self.admission_structured {
            let mut cloned = sc.clone();
            if let (Some(ref t), Some(map)) = (&self.timing, cloned.as_object_mut()) {
                map.insert("timing".to_string(), json!(t));
            }
            return cloned;
        }
        if self.is_clean_inline_success() {
            let mut obj = serde_json::Map::new();
            obj.insert("ok".to_string(), json!(true));
            obj.insert("exitCode".to_string(), json!(0));
            obj.insert("commandStarted".to_string(), json!(true));
            obj.insert("durationMs".to_string(), json!(self.duration_ms));
            if let Some(mb) = self.peak_memory_rounded() {
                obj.insert("peakMemoryMB".to_string(), json!(mb));
            }
            if self.queue_wait_ms > 0 {
                obj.insert("queueWaitMs".to_string(), json!(self.queue_wait_ms));
            }
            if let Some(ref t) = self.timing {
                obj.insert("timing".to_string(), json!(t));
            }
            return Value::Object(obj);
        }
        let delivery_json = self.delivery.as_ref().map(|d| {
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
        let artifact_json = self
            .delivery
            .as_ref()
            .and_then(|d| d.artifact.as_ref())
            .map(|a| json!(a))
            .unwrap_or(Value::Null);

        let mut obj = json!({
            "ok": self.ok,
            "exitCode": self.exit_code,
            "timedOut": self.timed_out,
            "memoryLimitHit": self.memory_limit_hit,
            "cancelled": self.cancelled,
            "killed": self.killed,
            "killReason": self.kill_reason,
            "peakMemoryMB": self.peak_memory_rounded(),
            "commandStarted": self.command_started,
            "mayHaveStarted": self.may_have_started,
            "durationMs": self.duration_ms,
            "queueWaitMs": self.queue_wait_ms,
            "errorType": self.error_type,
            "delivery": delivery_json,
            "artifact": artifact_json,
        });
        if let Some(ref decision) = self.admission_decision {
            obj["admissionDecision"] = json!(decision);
        }
        if let Some(retry) = self.retry_after_ms {
            obj["retryAfterMs"] = json!(retry);
        }
        if let Some(ref t) = self.timing {
            obj["timing"] = json!(t);
        }
        if !self.ok {
            let code = self
                .error_type
                .as_deref()
                .unwrap_or(if self.exit_code.is_some_and(|code| code != 0) {
                    "non_zero_exit"
                } else {
                    "execution_failed"
                });
            let msg = self
                .error_message
                .clone()
                .unwrap_or_else(|| format_status_headline(self));
            obj["error"] = json!({
                "code": code,
                "message": msg,
                "retryable": false,
            });
        }
        obj
    }

    pub fn into_tool_output(self) -> ToolCallOutput {
        // 接纳拒绝/排队超时/接纳取消：直接返回结构化诊断（绝不打 isError: true，并附分段 timing）
        if let Some(diag) = self.admission_diagnostic.clone() {
            if self.admission_structured.is_some() {
                let sc = self.to_structured_json();
                return ToolCallOutput::ok(diag, Some(sc));
            }
        }

        // 启动前参数或目录校验失败
        if !self.command_started && !self.may_have_started && self.delivery.is_none() {
            let code = self.error_type.as_deref().unwrap_or("invalid_arguments");
            let msg = self
                .error_message
                .as_deref()
                .unwrap_or("执行启动前失败，命令未启动");
            let hint = match code {
                "working_directory_missing" => Some("请检查 cwd 路径是否存在且为有效目录"),
                "invalid_arguments" => Some("请核对参数类型与取值范围后重新调用"),
                _ => None,
            };
            return ToolCallOutput::business_error(
                code,
                msg,
                false,
                hint,
                Some(self.to_structured_json()),
            );
        }

        let mut parts: Vec<String> = Vec::new();
        let elapsed = format_elapsed_ms(self.duration_ms);
        let stop_wait_suffix = if self.timed_out {
            self.timing
                .as_ref()
                .and_then(|t| t.stop_wait_ms)
                .filter(|&ms| ms > 0)
                .map(|ms| format!("（含停止等待 {}）", format_elapsed_ms(ms)))
                .unwrap_or_default()
        } else {
            String::new()
        };
        let peak_str = match self.peak_memory_rounded() {
            Some(mb) => format!("{mb}MB"),
            None => "未取得可信样本".to_string(),
        };
        let headline = format_status_headline(&self);
        parts.push(format!(
            "{headline} | 执行 {elapsed}{stop_wait_suffix} | 排队 {}ms | 内存峰值 {peak_str}",
            self.queue_wait_ms
        ));

        if let Some(ref msg) = self.error_message {
            if !msg.trim().is_empty() && !self.ok {
                parts.push(format!("ℹ️ 详情: {msg}"));
            }
        }

        if let Some(ref delivered) = self.delivery {
            if !delivered.stdout_text.is_empty() {
                parts.push(String::new());
                parts.push("📤 stdout:".to_string());
                parts.push(delivered.stdout_text.clone());
            }
            if !delivered.stderr_text.is_empty() {
                parts.push(String::new());
                parts.push("⚠️ stderr:".to_string());
                parts.push(delivered.stderr_text.clone());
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
        }

        let sc = self.to_structured_json();
        ToolCallOutput::ok(parts.join("\n"), Some(sc)).with_media(self.media)
    }
}

#[derive(Debug, PartialEq)]
struct JobCompletion {
    command_started: bool,
    may_have_started: bool,
    exit_code: Option<i32>,
    error_type: Option<String>,
}

fn job_completion(
    record: Option<&win_job::JobRunnerMetadata>,
    observed_start: bool,
    has_stdout: bool,
    interrupted: bool,
) -> JobCompletion {
    let start_error = record.and_then(|meta| meta.start_error_type.clone());
    let command_started = observed_start
        || record.is_some_and(|meta| meta.command_started)
        || (start_error.is_none() && has_stdout);
    let may_have_started = command_started || start_error.is_none();
    let exit_code = record.and_then(|meta| meta.child_exit_code).map(|code| code as i32);
    let error_type = if interrupted {
        None
    } else if start_error.is_some() {
        start_error
    } else if exit_code.is_none() || !command_started {
        Some("job_runner_metadata_missing".into())
    } else if !record.is_some_and(|meta| meta.terminal_confirmed) {
        Some("job_runner_cleanup_unconfirmed".into())
    } else {
        None
    };
    JobCompletion { command_started, may_have_started, exit_code, error_type }
}

#[cfg(test)]
mod completion_tests {
    use super::*;

    #[test]
    fn missing_record_never_means_not_started_or_nonzero_exit() {
        for (observed, output) in [(false, false), (false, true), (true, false)] {
            let result = job_completion(None, observed, output, false);
            assert!(result.may_have_started);
            assert_eq!(result.command_started, observed || output);
            assert_eq!(result.exit_code, None);
            assert_eq!(result.error_type.as_deref(), Some("job_runner_metadata_missing"));
            let mut outcome = ExecOutcome::pre_start_error("job_runner_metadata_missing", "未知", 0);
            outcome.command_started = result.command_started;
            outcome.may_have_started = result.may_have_started;
            let value = outcome.to_structured_json();
            assert_eq!(value["error"]["retryable"], false);
            assert_eq!(value["mayHaveStarted"], true);
            assert_eq!(value["error"]["code"], "job_runner_metadata_missing");
            assert!(!format_status_headline(&outcome).contains("未启动"));
            outcome.timed_out = true;
            assert!(!format_status_headline(&outcome).contains("未启动"));
            outcome.timed_out = false;
            outcome.cancelled = true;
            assert!(!format_status_headline(&outcome).contains("未启动"));
        }
        assert!(job_completion(None, false, false, true).error_type.is_none());
        let failed = ExecOutcome::pre_start_error("working_directory_missing", "目录不存在", 0);
        assert_eq!(failed.start_note(), "命令未启动");
    }
}

fn format_status_headline(outcome: &ExecOutcome) -> String {
    if outcome.ok {
        return "✅ 成功".to_string();
    }
    if outcome.memory_limit_hit {
        return "💀 内存超限".to_string();
    }
    if outcome.timed_out {
        return format!("⏱️ 超时 (execution_timeout，{})", outcome.start_note());
    }
    if outcome.cancelled {
        return format!("⏹️ 已取消 ({})", outcome.start_note());
    }
    if let Some(ref err_type) = outcome.error_type {
        return format!("❌ 失败 ({err_type}，{})", outcome.start_note());
    }
    if outcome.killed {
        let reason = outcome.kill_reason.as_deref().unwrap_or("killed");
        return format!("💀 被杀 ({reason})");
    }
    match outcome.exit_code {
        Some(code) => format!("❌ 失败 (exit {code})"),
        None => "❌ 失败".to_string(),
    }
}

pub(crate) fn delivery_mode_str(mode: DeliveryMode) -> &'static str {
    match mode {
        DeliveryMode::Auto => "auto",
        DeliveryMode::Inline => "inline",
        DeliveryMode::File => "file",
        DeliveryMode::Manifest => "manifest",
    }
}

/// `sandbox_exec` 工具统一入口。
pub async fn handle(
    ctx: &Arc<AppContext>,
    args: Value,
    call_ctx: &ToolCallContext,
) -> ToolCallOutput {
    let enter_at = Instant::now();
    let dispatch_ms = enter_at
        .saturating_duration_since(call_ctx.received_at)
        .as_millis() as u64;
    let params = match parse_exec_params(&args, &ctx.config, None) {
        Ok(p) => p,
        Err(mut err_output) => {
            let preflight_ms = enter_at.elapsed().as_millis() as u64;
            let timing = ExecTiming {
                trace_id: ExecTiming::new_trace_id(),
                received_at_ms: call_ctx.received_at_ms,
                runner_spawned_at_ms: None,
                ready_at_ms: win_job::now_epoch_ms(),
                dispatch_ms: Some(dispatch_ms),
                preflight_ms: Some(preflight_ms),
                admission_wait_ms: None,
                prepare_ms: None,
                runner_spawn_ms: None,
                process_run_ms: None,
                stop_wait_ms: None,
                output_collect_ms: None,
                total_ms: call_ctx.received_at.elapsed().as_millis() as u64,
                runner_detail: None,
                interpreter_startup_separable: false,
            };
            if let Some(Value::Object(ref mut map)) = err_output.structured {
                map.insert("timing".to_string(), json!(timing));
            }
            return err_output;
        }
    };
    let outcome = execute_single_from(ctx, params, call_ctx, enter_at).await;
    outcome.into_tool_output()
}

/// 解析并校验 `sandbox_exec`（及 `sandbox_batch` 单项）入参。
pub fn parse_exec_params(
    args: &Value,
    cfg: &SandboxConfig,
    default_max_memory_override: Option<u64>,
) -> Result<ExecParams, ToolCallOutput> {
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

    let code_raw = match args.get("code") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            if s.contains('\0') {
                return Err(invalid("code 不能包含 NUL 字符".to_string(), None));
            }
            if s.trim().is_empty() {
                None
            } else {
                Some(s.clone())
            }
        }
        Some(_) => return Err(invalid("code 必须是字符串".to_string(), None)),
    };

    let command_raw = match args.get("command") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            if s.contains('\0') {
                return Err(invalid("command 不能包含 NUL 字符".to_string(), None));
            }
            if s.trim().is_empty() {
                None
            } else {
                Some(s.clone())
            }
        }
        Some(_) => return Err(invalid("command 必须是字符串".to_string(), None)),
    };

    if code_raw.is_some() == command_raw.is_some() {
        return Err(invalid(
            "必须且只能提供 code 或 command 之一（空串视为未提供）".to_string(),
            Some("请二选一提供 code（代码字符串）或 command（系统命令），另一个不要传"),
        ));
    }

    let language = match args.get("language") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let norm = s.trim().to_lowercase();
            if norm.is_empty() {
                None
            } else if matches!(
                norm.as_str(),
                "python" | "node" | "powershell" | "cmd" | "bash"
            ) {
                Some(norm)
            } else {
                return Err(invalid(
                    format!("不支持的 language: {s}（可选：python/node/powershell/cmd/bash）"),
                    None,
                ));
            }
        }
        Some(_) => return Err(invalid("language 必须是字符串".to_string(), None)),
    };

    let cwd = match args.get("cwd") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            if s.contains('\0') {
                return Err(invalid("cwd 不能包含 NUL 字符".to_string(), None));
            }
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        }
        Some(_) => return Err(invalid("cwd 必须是字符串".to_string(), None)),
    };

    let env_spec = match args.get("env") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            if s.contains('\0') {
                return Err(invalid("env 不能包含 NUL 字符".to_string(), None));
            }
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        }
        Some(_) => return Err(invalid("env 必须是字符串".to_string(), None)),
    };

    let max_timeout_ms =
        read_env_u64("SANDBOX_EXEC_MAX_TIMEOUT_MS", 6 * 3600 * 1000, 1000, 24 * 3600 * 1000);
    let timeout_ms = match args.get("timeout") {
        None | Some(Value::Null) => DEFAULT_EXEC_TIMEOUT_MS,
        Some(v) => match parse_non_negative_u64(v) {
            Some(0) => 0,
            Some(ms) => ms.min(max_timeout_ms),
            None => {
                return Err(invalid(
                    "timeout 必须为非负数字（ms，0 表示不主动超时）".to_string(),
                    None,
                ))
            }
        },
    };

    let default_max_mem = default_max_memory_override
        .unwrap_or(DEFAULT_TOOL_MEMORY_MB)
        .clamp(MIN_PROCESS_TREE_MEMORY_MB, cfg.process_tree_max_memory_mb);
    let max_memory_mb = match args.get("maxMemoryMB") {
        None | Some(Value::Null) => default_max_mem,
        Some(v) => match parse_exact_u64(v) {
            Some(m)
                if m >= MIN_PROCESS_TREE_MEMORY_MB && m <= cfg.process_tree_max_memory_mb =>
            {
                m
            }
            _ => {
                return Err(invalid(
                    format!(
                        "maxMemoryMB 必须在 {}～{} MB 的整数范围内",
                        MIN_PROCESS_TREE_MEMORY_MB, cfg.process_tree_max_memory_mb
                    ),
                    None,
                ))
            }
        },
    };

    let memory_request_mb = match args.get("memoryRequestMB") {
        None | Some(Value::Null) => None,
        Some(v) => match parse_exact_u64(v) {
            Some(m) if m >= MIN_PROCESS_TREE_MEMORY_MB && m <= max_memory_mb => Some(m),
            _ => {
                return Err(invalid(
                    format!(
                        "memoryRequestMB 必须在 {}～{}（当前 maxMemoryMB）之间的整数 MB",
                        MIN_PROCESS_TREE_MEMORY_MB, max_memory_mb
                    ),
                    None,
                ))
            }
        },
    };

    let output_mode = match args.get("outputMode") {
        None | Some(Value::Null) => "full".to_string(),
        Some(Value::String(s)) => {
            let norm = s.trim().to_lowercase();
            if matches!(norm.as_str(), "full" | "tail" | "head" | "silent") {
                norm
            } else {
                return Err(invalid(
                    format!("不支持的 outputMode: {s}（可选：full/tail/head/silent）"),
                    None,
                ));
            }
        }
        Some(_) => return Err(invalid("outputMode 必须是字符串".to_string(), None)),
    };

    let delivery_mode = match args.get("deliveryMode") {
        None | Some(Value::Null) => DeliveryMode::Auto,
        Some(Value::String(s)) => {
            let norm = s.trim().to_lowercase();
            if matches!(norm.as_str(), "auto" | "inline" | "file" | "manifest") {
                DeliveryMode::from_opt(Some(&norm))
            } else {
                return Err(invalid(
                    format!("不支持的 deliveryMode: {s}（可选：auto/inline/file/manifest）"),
                    None,
                ));
            }
        }
        Some(_) => return Err(invalid("deliveryMode 必须是字符串".to_string(), None)),
    };

    let tail_lines = match args.get("tailLines") {
        None | Some(Value::Null) => DEFAULT_TAIL_LINES,
        Some(v) => match parse_non_negative_u64(v) {
            Some(n) if n >= 1 => n.min(100_000) as usize,
            _ => return Err(invalid("tailLines 必须是 >= 1 的数字".to_string(), None)),
        },
    };

    let max_lines = match args.get("maxLines") {
        None | Some(Value::Null) => None,
        Some(v) => match parse_non_negative_u64(v) {
            Some(n) if n >= 1 => Some(n.min(1_000_000) as usize),
            _ => return Err(invalid("maxLines 必须是 >= 1 的数字".to_string(), None)),
        },
    };

    let max_output = match args.get("maxOutput") {
        None | Some(Value::Null) => None,
        Some(v) => match parse_non_negative_u64(v) {
            Some(n) if n >= 100 => Some(n.min(16 * 1024 * 1024) as usize),
            _ => return Err(invalid("maxOutput 必须是 >= 100 的数字".to_string(), None)),
        },
    };

    let default_budget = read_env_u64("SANDBOX_ADMISSION_WAIT_MAX_MS", 10_000, 0, 10_000);
    let admission_budget_ms = match args.get("admissionBudgetMs") {
        None | Some(Value::Null) => default_budget,
        Some(v) => match parse_non_negative_u64(v) {
            Some(ms) => ms.min(10_000),
            None => {
                return Err(invalid(
                    "admissionBudgetMs 必须为 0～10000 的数字".to_string(),
                    None,
                ))
            }
        },
    };

    let retry_attempt = match args.get("retryAttempt") {
        None | Some(Value::Null) => 0u32,
        Some(v) => match parse_exact_u64(v) {
            Some(n) if n <= 4 => n as u32,
            _ => {
                return Err(invalid(
                    "retryAttempt 必须是 0～4 的整数".to_string(),
                    None,
                ))
            }
        },
    };

    let gpu = args.get("gpu").and_then(|v| v.as_bool()).unwrap_or(false);
    let max_vram_mb = args
        .get("maxVRAM_MB")
        .and_then(parse_non_negative_u64);

    let media = match args.get("media") {
        Some(Value::Bool(enabled)) => *enabled,
        None => crate::media::requested(code_raw.as_deref(), command_raw.as_deref()),
        _ => return Err(invalid("media 必须是布尔值".into(), None)),
    };
    Ok(ExecParams {
        media,
        code: code_raw,
        command: command_raw,
        language,
        cwd,
        env: env_spec,
        timeout_ms,
        max_memory_mb,
        memory_request_mb,
        max_output,
        output_mode,
        delivery_mode,
        tail_lines,
        max_lines,
        admission_budget_ms,
        retry_attempt,
        gpu,
        max_vram_mb,
        response_byte_budget: None,
        media_share_count: 1,
    })
}

enum LaunchPayload {
    Shell(String),
    Direct(String, Vec<String>),
}

struct TempFileGuard(Option<PathBuf>);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(ref p) = self.0 {
            let _ = std::fs::remove_file(p);
        }
    }
}

struct JobFilesGuard {
    meta: PathBuf,
    ctrl: PathBuf,
}

impl Drop for JobFilesGuard {
    fn drop(&mut self) {
        cleanup_job_files(&self.meta, &self.ctrl);
    }
}

/// 核心单任务受控执行引擎（供 `exec::handle` 与 `batch::handle` 共同复用）。
pub async fn execute_single(
    ctx: &Arc<AppContext>,
    params: ExecParams,
    call_ctx: &ToolCallContext,
) -> ExecOutcome {
    execute_single_from(ctx, params, call_ctx, Instant::now()).await
}

async fn execute_single_from(
    ctx: &Arc<AppContext>,
    params: ExecParams,
    call_ctx: &ToolCallContext,
    exec_enter: Instant,
) -> ExecOutcome {
    let trace_id = ExecTiming::new_trace_id();
    let dispatch_ms = exec_enter
        .saturating_duration_since(call_ctx.received_at)
        .as_millis() as u64;

    let build_early_timing = |preflight_ms: u64,
                              admission_wait_ms: Option<u64>,
                              prepare_ms: Option<u64>,
                              runner_spawn_ms: Option<u64>| ExecTiming {
        trace_id: trace_id.clone(),
        received_at_ms: call_ctx.received_at_ms,
        runner_spawned_at_ms: None,
        ready_at_ms: win_job::now_epoch_ms(),
        dispatch_ms: Some(dispatch_ms),
        preflight_ms: Some(preflight_ms),
        admission_wait_ms,
        prepare_ms,
        runner_spawn_ms,
        process_run_ms: None,
        stop_wait_ms: None,
        output_collect_ms: None,
        total_ms: call_ctx.received_at.elapsed().as_millis() as u64,
        runner_detail: None,
        interpreter_startup_separable: false,
    };

    // 防御性再次检查互斥性
    let has_code = params
        .code
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    let has_command = params
        .command
        .as_deref()
        .is_some_and(|s| !s.trim().is_empty());
    if has_code == has_command {
        return ExecOutcome::pre_start_error(
            "invalid_arguments",
            "必须且只能提供 code 或 command 之一（空串视为未提供）",
            0,
        )
        .with_timing(build_early_timing(exec_enter.elapsed().as_millis() as u64, None, None, None));
    }

    // 校验内存范围
    if params.max_memory_mb < MIN_PROCESS_TREE_MEMORY_MB
        || params.max_memory_mb > ctx.config.process_tree_max_memory_mb
    {
        return ExecOutcome::pre_start_error(
            "invalid_arguments",
            format!(
                "maxMemoryMB 必须在 {}～{} MB 之间",
                MIN_PROCESS_TREE_MEMORY_MB, ctx.config.process_tree_max_memory_mb
            ),
            0,
        )
        .with_timing(build_early_timing(exec_enter.elapsed().as_millis() as u64, None, None, None));
    }
    if let Some(req) = params.memory_request_mb {
        if req < MIN_PROCESS_TREE_MEMORY_MB || req > params.max_memory_mb {
            return ExecOutcome::pre_start_error(
                "invalid_arguments",
                format!(
                    "memoryRequestMB 必须在 {}～{} MB 之间",
                    MIN_PROCESS_TREE_MEMORY_MB, params.max_memory_mb
                ),
                0,
            )
            .with_timing(build_early_timing(exec_enter.elapsed().as_millis() as u64, None, None, None));
        }
    }

    // 处理 command 模式的前导 cd/pushd && 拆分（仅当未显式传 cwd）
    let mut effective_cwd = params.cwd.clone();
    let mut effective_command = params.command.clone();
    if effective_cwd.is_none() {
        if let Some(ref cmd_str) = effective_command {
            if let Some(caps) = CD_PREFIX_RE.captures(cmd_str.trim()) {
                let dir = caps
                    .get(1)
                    .or_else(|| caps.get(2))
                    .or_else(|| caps.get(3))
                    .map(|m| m.as_str().trim().to_string());
                let rest = caps.get(4).map(|m| m.as_str().trim().to_string());
                if let (Some(d), Some(r)) = (dir, rest) {
                    if !d.is_empty() && !r.is_empty() {
                        effective_cwd = Some(d);
                        effective_command = Some(r);
                    }
                }
            }
        }
    }

    // 启动前严格校验 cwd 存在性
    let cwd_path = if let Some(ref dir) = effective_cwd {
        let p = PathBuf::from(dir);
        if !p.is_dir() {
            return ExecOutcome::pre_start_error(
                "working_directory_missing",
                format!("工作目录不存在或不是有效目录: {dir}"),
                0,
            )
            .with_timing(build_early_timing(exec_enter.elapsed().as_millis() as u64, None, None, None));
        }
        std::path::absolute(&p).unwrap_or(p)
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    };

    let preflight_end = Instant::now();
    let preflight_ms = preflight_end
        .saturating_duration_since(exec_enter)
        .as_millis() as u64;

    if call_ctx.cancelled.load(Ordering::Acquire) {
        return ExecOutcome::cancelled_before_start(0)
            .with_timing(build_early_timing(preflight_ms, None, None, None));
    }

    // 推导启动预计内存并向全局 AdmissionController 申请租约
    let reservation_mb = ctx
        .admission
        .derive_memory_request_mb(params.max_memory_mb, params.memory_request_mb);
    let cancel_bridge = CancelBridge::new(&call_ctx.cancelled);
    let wait_start = preflight_end;
    let lease = match ctx
        .admission
        .acquire_cancellable(
            LeaseRequest {
                owner_id: call_ctx.owner_id.clone(),
                reservation_mb,
                admission_budget_ms: params.admission_budget_ms,
                retry_attempt: params.retry_attempt,
                control: false,
            },
            cancel_bridge.receiver(),
        )
        .await
    {
        Ok(l) => l,
        Err(e) => {
            drop(cancel_bridge);
            let wait_ms = wait_start.elapsed().as_millis() as u64;
            return ExecOutcome::from_admission_error(&ctx.admission, &e)
                .with_timing(build_early_timing(preflight_ms, Some(wait_ms), None, None));
        }
    };
    drop(cancel_bridge);
    let prepare_start = Instant::now();
    let queue_wait_ms = prepare_start
        .saturating_duration_since(wait_start)
        .as_millis() as u64;

    if call_ctx.cancelled.load(Ordering::Acquire) {
        lease.release();
        return ExecOutcome::cancelled_before_start(queue_wait_ms)
            .with_timing(build_early_timing(preflight_ms, Some(queue_wait_ms), None, None));
    }

    // 准备环境变量与执行载荷（临时脚本受 RAII Guard 保护，结束即清理）
    let (python_exe, extra_bin_dir) = env::resolve_python_env(params.env.as_deref());
    let mut env_map = normalize_windows_exec_env(
        env::build_exec_env(extra_bin_dir.as_deref(), params.gpu),
        extra_bin_dir.as_deref(),
    );
    if params.gpu {
        if let Some(max_vram_mb) = params.max_vram_mb {
            env_map.retain(|k, _| !k.eq_ignore_ascii_case("SANDBOX_MAX_VRAM_MB"));
            env_map.insert("SANDBOX_MAX_VRAM_MB".to_string(), max_vram_mb.to_string());
        }
    }

    let (mut payload, _script_guard) = match build_launch_payload(
        &ctx.config,
        params.code.as_deref(),
        effective_command.as_deref(),
        params.language.as_deref(),
        &python_exe,
    ) {
        Ok(pair) => pair,
        Err(msg) => {
            lease.release();
            let prep_ms = prepare_start.elapsed().as_millis() as u64;
            return ExecOutcome::pre_start_error("script_prepare_failed", msg, queue_wait_ms)
                .with_timing(build_early_timing(preflight_ms, Some(queue_wait_ms), Some(prep_ms), None));
        }
    };

    // 强制通过本二进制 `--job-runner` 启动受控子进程（绝不降级裸进程）
    let self_exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            lease.release();
            let prep_ms = prepare_start.elapsed().as_millis() as u64;
            return ExecOutcome::pre_start_error(
                "spawn_failed",
                format!("无法解析当前 sandbox-mcp 可执行路径: {e}"),
                queue_wait_ms,
            )
            .with_timing(build_early_timing(preflight_ms, Some(queue_wait_ms), Some(prep_ms), None));
        }
    };

    let capture = if params.media {
        let capture = match crate::media::Capture::create(
            &ctx.config.temp_dir,
            &cwd_path,
            &self_exe,
            &mut env_map,
            ctx.config.hard_response_bytes,
            params.media_share_count,
        ) {
            Ok(capture) => capture,
            Err(err) => {
                lease.release();
                let prep_ms = prepare_start.elapsed().as_millis() as u64;
                return ExecOutcome::pre_start_error(
                    "media_setup_failed", format!("无法准备媒体输出：{err}"), queue_wait_ms,
                )
                .with_timing(build_early_timing(preflight_ms, Some(queue_wait_ms), Some(prep_ms), None));
            }
        };
        if params.language.as_deref() == Some("node") && params.code.is_some() {
            if let LaunchPayload::Direct(_, args) = &mut payload {
                args.splice(0..0, ["--require".into(), capture.node_module().to_string_lossy().into_owned()]);
            }
        }
        Some(capture)
    } else {
        None
    };
    let (meta_path, ctrl_path) = output::make_temp_job_paths(&ctx.config, "exec");
    let _job_files_guard = JobFilesGuard {
        meta: meta_path.clone(),
        ctrl: ctrl_path.clone(),
    };

    let job_args = match &payload {
        LaunchPayload::Shell(shell_cmd) => win_job::build_job_runner_args(
            params.max_memory_mb,
            &meta_path,
            Some(&ctrl_path),
            Some(&cwd_path),
            Some(shell_cmd.as_str()),
            None,
        ),
        LaunchPayload::Direct(exe, cmd_args) => win_job::build_job_runner_args(
            params.max_memory_mb,
            &meta_path,
            Some(&ctrl_path),
            Some(&cwd_path),
            None,
            Some((exe.as_str(), cmd_args.as_slice())),
        ),
    };
    let mut cmd = Command::new(&self_exe);
    cmd.args(&job_args)
        .current_dir(&cwd_path)
        .env_clear()
        .envs(&env_map)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);

    let spawn_start = Instant::now();
    let prepare_ms = spawn_start
        .saturating_duration_since(prepare_start)
        .as_millis() as u64;
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            lease.release();
            let sp_ms = spawn_start.elapsed().as_millis() as u64;
            return ExecOutcome::pre_start_error(
                "spawn_failed",
                format!("启动 --job-runner 子进程失败: {e}"),
                queue_wait_ms,
            )
            .with_timing(build_early_timing(
                preflight_ms,
                Some(queue_wait_ms),
                Some(prepare_ms),
                Some(sp_ms),
            ));
        }
    };
    if let Some(pid) = child.id() {
        win_job::assign_pid_to_parent_job(pid);
    }
    let run_start = Instant::now();
    let runner_spawn_ms = run_start
        .saturating_duration_since(spawn_start)
        .as_millis() as u64;
    let runner_spawned_at_ms = win_job::now_epoch_ms();

    // 启动后立即标记 lease 已进入运行观测期
    lease.mark_started();

    // 异步并行读 stdout / stderr，杜绝 Windows 匿名管道缓冲区满死锁
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_task = tokio::spawn(async move { read_pipe_capped(stdout_pipe, PIPE_READ_CAP_BYTES).await });
    let stderr_task = tokio::spawn(async move { read_pipe_capped(stderr_pipe, PIPE_READ_CAP_BYTES).await });

    let mut timed_out = false;
    let mut cancelled = false;
    let mut memory_limit_hit = false;
    let mut killed = false;
    let mut kill_reason: Option<String> = None;
    let mut peak_memory_mb: Option<f64> = None;
    let mut command_started = false;

    let deadline = if params.timeout_ms > 0 {
        Some(tokio::time::Instant::now() + Duration::from_millis(params.timeout_ms))
    } else {
        None
    };
    let mut poll_ticker = tokio::time::interval(Duration::from_millis(100));
    poll_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let (runner_status, process_run_ms, stop_wait_ms, output_collect_start) = loop {
        tokio::select! {
            biased;
            res = child.wait() => {
                let done_at = Instant::now();
                let run_ms = done_at
                    .saturating_duration_since(run_start)
                    .as_millis() as u64;
                break (res.ok(), run_ms, 0u64, done_at);
            }
            _ = wait_for_atomic_true(&call_ctx.cancelled) => {
                let stop_signal_at = Instant::now();
                let run_ms = stop_signal_at
                    .saturating_duration_since(run_start)
                    .as_millis() as u64;
                cancelled = true;
                killed = true;
                kill_reason = Some("cancelled".to_string());
                write_cancel_control_file(&ctrl_path);
                let st = match tokio::time::timeout(Duration::from_millis(CANCEL_GRACE_MS), child.wait()).await {
                    Ok(res) => res.ok(),
                    Err(_) => {
                        let _ = child.kill().await;
                        child.wait().await.ok()
                    }
                };
                let stopped_at = Instant::now();
                let wait_ms = stopped_at
                    .saturating_duration_since(stop_signal_at)
                    .as_millis() as u64;
                break (st, run_ms, wait_ms, stopped_at);
            }
            _ = sleep_until_opt(deadline) => {
                let stop_signal_at = Instant::now();
                let run_ms = stop_signal_at
                    .saturating_duration_since(run_start)
                    .as_millis() as u64;
                timed_out = true;
                killed = true;
                kill_reason = Some("timeout".to_string());
                write_cancel_control_file(&ctrl_path);
                let st = match tokio::time::timeout(Duration::from_millis(CANCEL_GRACE_MS), child.wait()).await {
                    Ok(res) => res.ok(),
                    Err(_) => {
                        let _ = child.kill().await;
                        child.wait().await.ok()
                    }
                };
                let stopped_at = Instant::now();
                let wait_ms = stopped_at
                    .saturating_duration_since(stop_signal_at)
                    .as_millis() as u64;
                break (st, run_ms, wait_ms, stopped_at);
            }
            _ = poll_ticker.tick() => {
                if let Ok(meta) = win_job::read_job_metadata(&meta_path) {
                    let mb = meta.peak_memory_bytes as f64 / (1024.0 * 1024.0);
                    peak_memory_mb = Some(peak_memory_mb.map_or(mb, |prev| prev.max(mb)));
                    lease.observe_memory_mb(mb);
                    if meta.command_started {
                        command_started = true;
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

    let duration_ms = output_collect_start
        .saturating_duration_since(run_start)
        .as_millis() as u64;

    // 收集 stdout / stderr（加超时保护防孤儿句柄阻塞）
    let stdout_bytes = match tokio::time::timeout(Duration::from_millis(PIPE_DRAIN_TIMEOUT_MS), stdout_task).await {
        Ok(Ok(buf)) => buf,
        _ => Vec::new(),
    };
    let stderr_bytes = match tokio::time::timeout(Duration::from_millis(PIPE_DRAIN_TIMEOUT_MS), stderr_task).await {
        Ok(Ok(buf)) => buf,
        _ => Vec::new(),
    };

    // 结束后读取最终 JobRunnerMetadata
    let final_record = win_job::read_job_metadata(&meta_path).ok();
    if let Some(meta) = &final_record {
        let mb = meta.peak_memory_bytes as f64 / (1024.0 * 1024.0);
        if meta.command_started || meta.peak_memory_bytes > 0 {
            peak_memory_mb = Some(peak_memory_mb.map_or(mb, |prev| prev.max(mb)));
        }
        if meta.memory_limit_hit {
            memory_limit_hit = true;
            killed = true;
            kill_reason = Some("memory".to_string());
        }
    }
    let interrupted = killed || timed_out || memory_limit_hit || cancelled;
    let JobCompletion { command_started, may_have_started, exit_code, error_type: completion_error } =
        job_completion(final_record.as_ref(), command_started, !stdout_bytes.is_empty(), interrupted);

    // 释放资源租约（Drop 也会保证释放）
    lease.release();

    let ok = command_started
        && !killed
        && !timed_out
        && !memory_limit_hit
        && !cancelled
        && completion_error.is_none()
        && exit_code == Some(0);

    let error_type = if completion_error.is_some() {
        completion_error
    } else if memory_limit_hit {
        Some("memory_limit_exceeded".to_string())
    } else if timed_out {
        Some("execution_timeout".to_string())
    } else if cancelled {
        Some("cancelled".to_string())
    } else if killed {
        kill_reason.clone()
    } else {
        None
    };

    let error_note = error_type.clone().or_else(|| {
        if !ok {
            exit_code.map(|c| format!("exitCode={c}"))
        } else {
            None
        }
    });

    let media = capture.map(crate::media::Capture::finish).unwrap_or_default();
    let text_budget = media.text_budget(params.response_byte_budget.unwrap_or(ctx.config.hard_response_bytes));
    let delivered = output::deliver_output(
        &ctx.config,
        &stdout_bytes,
        &stderr_bytes,
        params.delivery_mode,
        interrupted,
        &params.output_mode,
        params.max_lines,
        params.tail_lines,
        params.max_output,
        Some(text_budget),
        error_note.as_deref(),
    );

    let cleanup_confirmed = final_record.as_ref().is_some_and(|meta| meta.terminal_confirmed);
    let error_message = if interrupted && !cleanup_confirmed {
        Some("已请求停止，尚未确认进程树清理完成。请核对原任务和实际改动，勿自动重试。".to_string())
    } else if memory_limit_hit {
        Some(format!(
            "进程树提交内存超过硬上限 {}MB，已被 Windows Job Object 终止",
            params.max_memory_mb
        ))
    } else if timed_out {
        Some(format!("命令执行超过 {}ms 超时上限并已终止", params.timeout_ms))
    } else if cancelled {
        Some("执行已取消并终止进程树".to_string())
    } else if error_type.as_deref() == Some("job_runner_metadata_missing") {
        let runner_note = runner_status.and_then(|status| status.code())
            .map(|code| format!("仅取得执行器退出码 {code}，"))
            .unwrap_or_default();
        Some(format!("未取得最终执行记录，{runner_note}无法确认命令结果。请先核对已有输出和实际改动，勿自动重试。"))
    } else if error_type.as_deref() == Some("job_runner_cleanup_unconfirmed") {
        Some("命令已退出，尚未确认进程树清理完成。请核对原任务，勿自动重试。".to_string())
    } else {
        None
    };

    let output_collect_ms = output_collect_start.elapsed().as_millis() as u64;
    let ready_at_ms = win_job::now_epoch_ms();
    let total_ms = call_ctx.received_at.elapsed().as_millis() as u64;
    let runner_detail = final_record.as_ref().and_then(|m| {
        if m.child_pid.is_none()
            && m.runner_entered_at_ms.is_none()
            && m.child_resumed_at_ms.is_none()
            && m.runner_to_child_resume_ms.is_none()
            && m.child_run_ms.is_none()
            && m.runner_cleanup_ms.is_none()
        {
            None
        } else {
            Some(ExecRunnerTiming {
                child_pid: m.child_pid,
                entered_at_ms: m.runner_entered_at_ms,
                child_resumed_at_ms: m.child_resumed_at_ms,
                to_child_resume_ms: m.runner_to_child_resume_ms,
                child_run_ms: m.child_run_ms,
                cleanup_ms: m.runner_cleanup_ms,
            })
        }
    });
    let timing = ExecTiming {
        trace_id,
        received_at_ms: call_ctx.received_at_ms,
        runner_spawned_at_ms: Some(runner_spawned_at_ms),
        ready_at_ms,
        dispatch_ms: Some(dispatch_ms),
        preflight_ms: Some(preflight_ms),
        admission_wait_ms: Some(queue_wait_ms),
        prepare_ms: Some(prepare_ms),
        runner_spawn_ms: Some(runner_spawn_ms),
        process_run_ms: Some(process_run_ms),
        stop_wait_ms: Some(stop_wait_ms),
        output_collect_ms: Some(output_collect_ms),
        total_ms,
        runner_detail,
        interpreter_startup_separable: false,
    };

    ExecOutcome {
        media,
        ok,
        exit_code,
        timed_out,
        memory_limit_hit,
        cancelled,
        killed: killed && cleanup_confirmed,
        kill_reason,
        peak_memory_mb,
        command_started,
        may_have_started,
        duration_ms,
        queue_wait_ms,
        error_type,
        error_message,
        retry_after_ms: None,
        admission_decision: None,
        admission_diagnostic: None,
        admission_structured: None,
        delivery: Some(delivered),
        timing: Some(timing),
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn wrap_powershell_command(cmd_str: &str) -> String {
    format!(
        "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n{cmd_str}\n$__sb_ok = $?; $__sb_ec = if (Test-Path Variable:LASTEXITCODE) {{ $LASTEXITCODE }} else {{ $null }}; if (-not $__sb_ok) {{ if ($null -ne $__sb_ec -and $__sb_ec -ne 0) {{ exit $__sb_ec }} else {{ exit 1 }} }}"
    )
}

#[cfg_attr(not(windows), allow(dead_code))]
fn has_unquoted_shell_chain(cmd: &str) -> bool {
    let bytes = cmd.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut in_single = false;
    let mut in_double = false;
    while i < len {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                if i + 1 < len && bytes[i + 1] == b'\'' {
                    i += 2;
                    continue;
                }
                in_single = false;
            }
            i += 1;
            continue;
        }
        if in_double {
            // PowerShell 双引号转义为 `"` / `` 与 ""，不把 Windows 路径末尾的反斜杠 \" 当作转义
            if b == b'`' && i + 1 < len && matches!(bytes[i + 1], b'"' | b'`') {
                i += 2;
                continue;
            }
            if b == b'"' {
                if i + 1 < len && bytes[i + 1] == b'"' {
                    i += 2;
                    continue;
                }
                in_double = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'#' if i == 0 || bytes[i - 1].is_ascii_whitespace() => {
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'\'' => {
                in_single = true;
                i += 1;
            }
            b'"' => {
                in_double = true;
                i += 1;
            }
            b'&' if i + 1 < len && bytes[i + 1] == b'&' => return true,
            b'|' if i + 1 < len && bytes[i + 1] == b'|' => return true,
            _ => {
                i += 1;
            }
        }
    }
    false
}

#[cfg_attr(not(windows), allow(dead_code))]
fn should_use_cmd_shell(cmd_str: &str) -> bool {
    has_unquoted_shell_chain(cmd_str)
}

fn build_launch_payload(
    cfg: &SandboxConfig,
    code: Option<&str>,
    command: Option<&str>,
    language: Option<&str>,
    python_exe: &str,
) -> Result<(LaunchPayload, TempFileGuard), String> {
    if let Some(code_str) = code {
        let lang = language.unwrap_or("python");
        match lang {
            "python" => {
                let script = env::write_temp_script(cfg, "python", code_str)
                    .map_err(|e| format!("写入 Python 临时脚本失败: {e}"))?;
                let script_str = script.to_string_lossy().to_string();
                Ok((
                    LaunchPayload::Direct(
                        python_exe.to_string(),
                        vec!["-u".to_string(), script_str],
                    ),
                    TempFileGuard(Some(script)),
                ))
            }
            "node" => {
                let mut script = env::write_temp_script(cfg, "node", code_str)
                    .map_err(|e| format!("写入 Node 临时脚本失败: {e}"))?;
                // CommonJS 代码（使用 require/module.exports 且不含 ESM 语法）转为 .cjs 避免 .mjs 报 require 未定义
                if CJS_HINT_RE.is_match(code_str) && !ESM_HINT_RE.is_match(code_str) {
                    let cjs = script.with_extension("cjs");
                    if std::fs::rename(&script, &cjs).is_ok() {
                        script = cjs;
                    }
                }
                let node_exe = env::detect_environment()
                    .node_path
                    .clone()
                    .unwrap_or_else(|| "node".to_string());
                let script_str = script.to_string_lossy().to_string();
                Ok((
                    LaunchPayload::Direct(node_exe, vec![script_str]),
                    TempFileGuard(Some(script)),
                ))
            }
            "powershell" => {
                let script = env::write_temp_script(cfg, "powershell", code_str)
                    .map_err(|e| format!("写入 PowerShell 临时脚本失败: {e}"))?;
                let escaped = script.to_string_lossy().replace('\'', "''");
                let wrapped = format!(
                    "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & '{escaped}'; $__sb_ok = $?; $__sb_ec = if (Test-Path Variable:LASTEXITCODE) {{ $LASTEXITCODE }} else {{ $null }}; if (-not $__sb_ok) {{ if ($null -ne $__sb_ec -and $__sb_ec -ne 0) {{ exit $__sb_ec }} else {{ exit 1 }} }} elseif ($null -ne $__sb_ec) {{ exit $__sb_ec }}"
                );
                Ok((
                    LaunchPayload::Direct(
                        "powershell".to_string(),
                        vec![
                            "-NoProfile".to_string(),
                            "-NonInteractive".to_string(),
                            "-ExecutionPolicy".to_string(),
                            "Bypass".to_string(),
                            "-Command".to_string(),
                            wrapped,
                        ],
                    ),
                    TempFileGuard(Some(script)),
                ))
            }
            "cmd" => {
                let bat = format!("@echo off\r\nchcp 65001 >nul\r\n{code_str}\r\n");
                let script = env::write_temp_script(cfg, "cmd", &bat)
                    .map_err(|e| format!("写入 CMD 临时脚本失败: {e}"))?;
                #[cfg(windows)]
                {
                    let shell_cmd = format!("chcp 65001 >nul & call \"{}\"", script.display());
                    Ok((LaunchPayload::Shell(shell_cmd), TempFileGuard(Some(script))))
                }
                #[cfg(not(windows))]
                {
                    let script_str = script.to_string_lossy().to_string();
                    Ok((
                        LaunchPayload::Direct("sh".to_string(), vec![script_str]),
                        TempFileGuard(Some(script)),
                    ))
                }
            }
            "bash" => {
                let script = env::write_temp_script(cfg, "bash", code_str)
                    .map_err(|e| format!("写入 Bash 临时脚本失败: {e}"))?;
                let bash_exe = env::detect_environment()
                    .bash_path
                    .clone()
                    .unwrap_or_else(|| "bash".to_string());
                let script_str = script.to_string_lossy().to_string();
                Ok((
                    LaunchPayload::Direct(bash_exe, vec![script_str]),
                    TempFileGuard(Some(script)),
                ))
            }
            other => Err(format!("不支持的 language: {other}")),
        }
    } else if let Some(cmd_str) = command {
        #[cfg(windows)]
        {
            match language {
                Some("cmd") => Ok((
                    LaunchPayload::Shell(format!("chcp 65001 >nul & {cmd_str}")),
                    TempFileGuard(None),
                )),
                Some("bash") => {
                    let bash_exe = env::detect_environment()
                        .bash_path
                        .clone()
                        .unwrap_or_else(|| "bash".to_string());
                    Ok((
                        LaunchPayload::Direct(bash_exe, vec!["-c".to_string(), cmd_str.to_string()]),
                        TempFileGuard(None),
                    ))
                }
                Some("powershell") => {
                    let wrapped = wrap_powershell_command(cmd_str);
                    Ok((
                        LaunchPayload::Direct(
                            "powershell".to_string(),
                            vec![
                                "-NoProfile".to_string(),
                                "-NonInteractive".to_string(),
                                "-Command".to_string(),
                                wrapped,
                            ],
                        ),
                        TempFileGuard(None),
                    ))
                }
                Some("python") => {
                    if !cmd_str.contains('\n') && cmd_str.len() < 4000 {
                        Ok((
                            LaunchPayload::Direct(
                                python_exe.to_string(),
                                vec!["-u".to_string(), "-c".to_string(), cmd_str.to_string()],
                            ),
                            TempFileGuard(None),
                        ))
                    } else {
                        let script = env::write_temp_script(cfg, "python", cmd_str)
                            .map_err(|e| format!("写入 Python 临时脚本失败: {e}"))?;
                        let script_str = script.to_string_lossy().to_string();
                        Ok((
                            LaunchPayload::Direct(
                                python_exe.to_string(),
                                vec!["-u".to_string(), script_str],
                            ),
                            TempFileGuard(Some(script)),
                        ))
                    }
                }
                Some("node") => {
                    let node_exe = env::detect_environment()
                        .node_path
                        .clone()
                        .unwrap_or_else(|| "node".to_string());
                    if !cmd_str.contains('\n') && cmd_str.len() < 4000 {
                        Ok((
                            LaunchPayload::Direct(
                                node_exe,
                                vec!["-e".to_string(), cmd_str.to_string()],
                            ),
                            TempFileGuard(None),
                        ))
                    } else {
                        let mut script = env::write_temp_script(cfg, "node", cmd_str)
                            .map_err(|e| format!("写入 Node 临时脚本失败: {e}"))?;
                        if CJS_HINT_RE.is_match(cmd_str) && !ESM_HINT_RE.is_match(cmd_str) {
                            let cjs = script.with_extension("cjs");
                            if std::fs::rename(&script, &cjs).is_ok() {
                                script = cjs;
                            }
                        }
                        let script_str = script.to_string_lossy().to_string();
                        Ok((
                            LaunchPayload::Direct(node_exe, vec![script_str]),
                            TempFileGuard(Some(script)),
                        ))
                    }
                }
                _ => {
                    // 未显式指定语言：仅含引号外 && / || 时自动走 cmd（PS 5.1 不支持），否则走 PowerShell UTF-8 包装并传播退出码
                    if should_use_cmd_shell(cmd_str) {
                        Ok((
                            LaunchPayload::Shell(format!("chcp 65001 >nul & {cmd_str}")),
                            TempFileGuard(None),
                        ))
                    } else {
                        let wrapped = wrap_powershell_command(cmd_str);
                        Ok((
                            LaunchPayload::Direct(
                                "powershell".to_string(),
                                vec![
                                    "-NoProfile".to_string(),
                                    "-NonInteractive".to_string(),
                                    "-Command".to_string(),
                                    wrapped,
                                ],
                            ),
                            TempFileGuard(None),
                        ))
                    }
                }
            }
        }
        #[cfg(not(windows))]
        {
            match language {
                Some("python") => Ok((
                    LaunchPayload::Direct(
                        python_exe.to_string(),
                        vec!["-u".to_string(), "-c".to_string(), cmd_str.to_string()],
                    ),
                    TempFileGuard(None),
                )),
                Some("node") => {
                    let node_exe = env::detect_environment()
                        .node_path
                        .clone()
                        .unwrap_or_else(|| "node".to_string());
                    Ok((
                        LaunchPayload::Direct(node_exe, vec!["-e".to_string(), cmd_str.to_string()]),
                        TempFileGuard(None),
                    ))
                }
                Some("bash") => Ok((
                    LaunchPayload::Direct(
                        "bash".to_string(),
                        vec!["-c".to_string(), cmd_str.to_string()],
                    ),
                    TempFileGuard(None),
                )),
                _ => Ok((
                    LaunchPayload::Direct(
                        "sh".to_string(),
                        vec!["-c".to_string(), cmd_str.to_string()],
                    ),
                    TempFileGuard(None),
                )),
            }
        }
    } else {
        Err("必须提供 code 或 command 之一".to_string())
    }
}

/// 规范化 Windows 大小写不敏感环境变量（去重 `Path`/`PATH`、清除任意大小写 `PYTHONUTF8` 并注入受管短任务标记 `SANDBOX_EPHEMERAL_JOB=1`）。
fn normalize_windows_exec_env(
    mut env_map: std::collections::HashMap<String, String>,
    extra_bin_dir: Option<&Path>,
) -> std::collections::HashMap<String, String> {
    env_map.retain(|k, _| {
        !k.eq_ignore_ascii_case("PYTHONUTF8") && !k.eq_ignore_ascii_case("SANDBOX_EPHEMERAL_JOB")
    });
    env_map.insert("SANDBOX_EPHEMERAL_JOB".to_string(), "1".to_string());
    if let Some(dir) = extra_bin_dir {
        let mut path_keys: Vec<String> = env_map
            .keys()
            .filter(|k| k.eq_ignore_ascii_case("PATH"))
            .cloned()
            .collect();
        path_keys.sort();
        let mut existing_segments: Vec<String> = Vec::new();
        for k in path_keys {
            if let Some(val) = env_map.remove(&k) {
                if !val.is_empty() {
                    existing_segments.push(val);
                }
            }
        }
        let prefix = format!("{};{}", dir.display(), dir.join("Scripts").display());
        let merged = if existing_segments.is_empty() {
            prefix
        } else {
            let joined = existing_segments.join(";");
            if joined.starts_with(&prefix) {
                joined
            } else {
                format!("{prefix};{joined}")
            }
        };
        env_map.insert("PATH".to_string(), merged);
    }
    env_map
}

/// 异步排空管道字节流；超过上限后继续排空但不继续扩大内存，避免子进程阻塞且防止父进程 OOM。
async fn read_pipe_capped<R: tokio::io::AsyncRead + Unpin>(
    pipe: Option<R>,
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
                if out.len() < cap_bytes {
                    let take = n.min(cap_bytes - out.len());
                    out.extend_from_slice(&chunk[..take]);
                }
            }
            Err(_) => break,
        }
    }
    out
}

/// 将 `Arc<AtomicBool>` 桥接为 `tokio::sync::watch::Receiver<bool>`，Drop 时自动中止后台轮询协程。
pub(crate) struct CancelBridge {
    rx: watch::Receiver<bool>,
    handle: Option<tokio::task::JoinHandle<()>>,
}

impl CancelBridge {
    pub(crate) fn new(cancelled: &Arc<AtomicBool>) -> Self {
        let initial = cancelled.load(Ordering::Acquire);
        let (tx, rx) = watch::channel(initial);
        if initial {
            return Self { rx, handle: None };
        }
        let flag = Arc::clone(cancelled);
        let handle = tokio::spawn(async move {
            loop {
                if flag.load(Ordering::Acquire) {
                    let _ = tx.send(true);
                    break;
                }
                if tx.is_closed() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        });
        Self {
            rx,
            handle: Some(handle),
        }
    }

    pub(crate) fn receiver(&self) -> watch::Receiver<bool> {
        self.rx.clone()
    }
}

impl Drop for CancelBridge {
    fn drop(&mut self) {
        if let Some(ref h) = self.handle {
            h.abort();
        }
    }
}

pub(crate) async fn wait_for_atomic_true(flag: &Arc<AtomicBool>) {
    while !flag.load(Ordering::Acquire) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

pub(crate) async fn sleep_until_opt(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(d) => tokio::time::sleep_until(d).await,
        None => std::future::pending().await,
    }
}

pub(crate) fn write_cancel_control_file(path: &Path) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = PathBuf::from(format!("{}.tmp-{}", path.display(), std::process::id()));
    if std::fs::write(&tmp, b"cancel").is_ok() {
        if std::fs::rename(&tmp, path).is_err() {
            let _ = std::fs::write(path, b"cancel");
            let _ = std::fs::remove_file(&tmp);
        }
    } else {
        let _ = std::fs::write(path, b"cancel");
    }
}

pub(crate) fn cleanup_job_files(meta_path: &Path, ctrl_path: &Path) {
    win_job::cleanup_temp_job(meta_path, ctrl_path);
}

pub(crate) fn format_elapsed_ms(ms: u64) -> String {
    if ms < 1000 {
        format!("{ms}ms")
    } else if ms < 60_000 {
        format!("{:.1}s", ms as f64 / 1000.0)
    } else {
        let total_secs = ms / 1000;
        let mins = total_secs / 60;
        let secs = total_secs % 60;
        format!("{mins}m{secs}s")
    }
}

pub(crate) fn parse_exact_u64(v: &Value) -> Option<u64> {
    if let Some(u) = v.as_u64() {
        return Some(u);
    }
    if let Some(i) = v.as_i64() {
        return u64::try_from(i).ok();
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= (u64::MAX as f64) {
            return Some(f as u64);
        }
    }
    None
}

pub(crate) fn parse_non_negative_u64(v: &Value) -> Option<u64> {
    if let Some(u) = v.as_u64() {
        return Some(u);
    }
    if let Some(i) = v.as_i64() {
        return u64::try_from(i).ok();
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() && f >= 0.0 && f <= (u64::MAX as f64) {
            return Some(f.round() as u64);
        }
    }
    None
}

fn describe_blocking_reason(code: &str) -> String {
    let desc = match code {
        "recovery_pending" => "后台任务恢复尚未完成，等待恢复完成",
        "recovery_failed" => "后台恢复异常，等待人工或服务确认",
        "pressure_sample_missing" => "缺少系统内存采样，检查内存监控线程",
        "pressure_sample_stale" => "内存采样已过期，等待新鲜采样",
        "windows_low_memory" => "Windows 已报告低内存信号，等待系统压力缓解",
        "physical_memory_critical" => "物理可用内存触及临界底线，等待余量回升",
        "commit_memory_critical" => "系统提交内存余量触及临界底线，等待余量回升",
        "physical_memory_yellow" => "物理内存处于黄色警戒区，重请求暂缓入场",
        "commit_memory_yellow" => "提交内存处于黄色警戒区，重请求暂缓入场",
        "fixed_admission_limit" => "固定额度模式并发预留已达接纳上限（不代表整机物理内存耗尽）",
        "fixed_hard_limit" => "固定额度模式达到硬保护上限",
        _ => "未识别的接纳阻断条件，请检查调度诊断",
    };
    format!("{desc}（{code}）")
}

/// 统一格式化 `AdmissionError` 的清晰诊断 Markdown 与完整 `structuredContent`（供 `exec`/`batch`/`codex` 共用）。
pub(crate) fn format_admission_error(
    admission: &AdmissionController,
    err: &AdmissionError,
) -> (String, Value) {
    let snap = admission.snapshot();
    let dec = &err.admission_decision;
    let desc = match err.code.as_str() {
        "admission_timeout" => "资源接纳等待超时",
        "admission_aborted" => "资源接纳等待已取消",
        "admission_queue_full" => "资源接纳等待队列已满",
        _ => "资源接纳未通过",
    };
    let mode_label = match dec.admission_mode {
        AdmissionMode::Watermark => "动态水位",
        AdmissionMode::Fixed => "固定额度",
    };

    let mut reasons: Vec<String> = dec
        .blocked_by
        .iter()
        .map(|c| describe_blocking_reason(c))
        .collect();
    if err.code == "admission_queue_full" {
        reasons.push("等待队列达到容量上限，请等待队列消退".to_string());
    } else if err.code == "admission_aborted" {
        reasons.push("调用方已取消请求，不代表系统内存不足".to_string());
    }
    if reasons.is_empty() {
        reasons.push("未提供具体阻断条件，不能据此认定整机内存不足".to_string());
    }

    let phys_now = snap
        .latest_sample
        .map(|s| format!("{}MB", s.physical_available_mb))
        .unwrap_or_else(|| "未采样".to_string());
    let phys_proj = dec
        .projected_physical_available_mb
        .map(|v| format!("{v}MB"))
        .unwrap_or_else(|| "未提供".to_string());
    let commit_now = snap
        .latest_sample
        .map(|s| format!("{}MB", s.commit_available_mb))
        .unwrap_or_else(|| "未采样".to_string());
    let commit_proj = dec
        .projected_commit_available_mb
        .map(|v| format!("{v}MB"))
        .unwrap_or_else(|| "未提供".to_string());
    let sample_age = dec
        .pressure_sample_age_ms
        .map(|v| format!("{v}ms"))
        .unwrap_or_else(|| "未采样".to_string());

    let mut lines = vec![
        format!(
            "❌ {}: 命令尚未启动；{}（已等待 {}ms）。",
            err.code, desc, err.queue_wait_ms
        ),
        format!(
            "有效请求：{}MB；接纳策略：{}；物理扣减权重：{:.2}。",
            dec.reserved_mb, mode_label, dec.physical_reservation_weight
        ),
        format!("实际阻断：{}。", reasons.join("；")),
        format!(
            "内存快照：物理可用 {phys_now} → 接纳后预计 {phys_proj}；提交余量 {commit_now} → 接纳后预计 {commit_proj}；采样年龄 {sample_age}。"
        ),
        format!(
            "调度快照：启动待观测预估 {}MB；实测占用 {:.1}MB；活跃租约 {}；队列 {}。",
            dec.startup_reserved_mb, snap.observed_memory_mb, snap.active_leases, snap.queued
        ),
    ];

    if err.code == "admission_aborted" {
        lines.push("处理：请求已取消，不要自动重试或循环重发。".to_string());
    } else if err.retry_after_ms > 0 {
        lines.push(format!(
            "处理：建议至少等待 {}ms 后通过 sandbox_status 查看水位改善再决定是否重试；不要并发或盲目低报 memoryRequestMB。",
            err.retry_after_ms
        ));
    } else {
        lines.push(
            "处理：请先通过 sandbox_status 查看资源水位变化后再决定下一步，不要立即并发重发。"
                .to_string(),
        );
    }

    let structured = json!({
        "ok": false,
        "commandStarted": false,
        "mayHaveStarted": false,
        "errorType": err.code,
        "queueWaitMs": err.queue_wait_ms,
        "retryAfterMs": err.retry_after_ms,
        "admissionDecision": dec,
        "memoryPressure": {
            "pressureLevel": snap.pressure_level,
            "activeReservedMB": snap.active_reserved_mb,
            "startupReservedMB": snap.startup_reserved_mb,
            "observedMemoryMB": snap.observed_memory_mb,
            "admissionLimitMB": snap.limits.admission_limit_mb,
            "hardLimitMB": snap.limits.hard_limit_mb,
            "systemAvailableMemoryMB": snap.latest_sample.map(|s| s.physical_available_mb),
            "systemHeadroomMB": snap.limits.system_headroom_mb,
            "commitAvailableMemoryMB": snap.latest_sample.map(|s| s.commit_available_mb),
            "commitHeadroomMB": snap.limits.commit_headroom_mb,
            "commitCriticalFloorMB": snap.limits.commit_critical_floor_mb,
            "queued": snap.queued,
        },
        "error": {
            "code": err.code,
            "message": err.message,
            "retryable": err.code != "admission_aborted",
        },
    });

    (lines.join("\n"), structured)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::output::{ChannelStats, DeliveredOutput, DeliveryMode};

    fn dummy_stats(raw: usize) -> ChannelStats {
        ChannelStats {
            raw_bytes: raw,
            lines: if raw > 0 { 1 } else { 0 },
            estimated_tokens: if raw > 0 { 1 } else { 0 },
            sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".to_string(),
        }
    }

    fn base_delivery(mode: DeliveryMode, complete: bool) -> DeliveredOutput {
        DeliveredOutput {
            requested_mode: DeliveryMode::Auto,
            mode,
            complete,
            stdout_text: "OK".to_string(),
            stderr_text: String::new(),
            stdout_stats: dummy_stats(2),
            stderr_stats: dummy_stats(0),
            combined_raw_bytes: 2,
            combined_lines: 1,
            combined_estimated_tokens: 1,
            reasons: Vec::new(),
            artifact: None,
        }
    }

    #[test]
    fn clean_inline_success_emits_compact_structured_content() {
        let outcome = ExecOutcome {
            media: Default::default(),
            ok: true,
            exit_code: Some(0),
            timed_out: false,
            memory_limit_hit: false,
            cancelled: false,
            killed: false,
            kill_reason: None,
            peak_memory_mb: Some(27.4),
            command_started: true,
            may_have_started: true,
            duration_ms: 142,
            queue_wait_ms: 0,
            error_type: None,
            error_message: None,
            retry_after_ms: None,
            admission_decision: None,
            admission_diagnostic: None,
            admission_structured: None,
            delivery: Some(base_delivery(DeliveryMode::Inline, true)),
            timing: None,
        };
        let sc = outcome.to_structured_json();
        assert_eq!(sc["ok"], json!(true));
        assert_eq!(sc["exitCode"], json!(0));
        assert_eq!(sc["commandStarted"], json!(true));
        assert_eq!(sc["durationMs"], json!(142));
        assert_eq!(sc["peakMemoryMB"], json!(27));
        assert!(sc.get("delivery").is_none());
        assert!(sc.get("artifact").is_none());
        assert!(sc.get("timedOut").is_none());
        assert!(sc.get("errorType").is_none());
        assert!(sc.get("queueWaitMs").is_none());
    }

    #[test]
    fn clean_inline_success_with_timing_keeps_short_text_and_exposes_structured_timing() {
        let timing = ExecTiming {
            trace_id: "exec-aabbccddeeff".to_string(),
            received_at_ms: 1_700_000_000_000,
            runner_spawned_at_ms: Some(1_700_000_000_012),
            ready_at_ms: 1_700_000_000_160,
            dispatch_ms: Some(2),
            preflight_ms: Some(3),
            admission_wait_ms: Some(0),
            prepare_ms: Some(4),
            runner_spawn_ms: Some(3),
            process_run_ms: Some(130),
            stop_wait_ms: Some(0),
            output_collect_ms: Some(18),
            total_ms: 160,
            runner_detail: Some(ExecRunnerTiming {
                child_pid: Some(24680),
                entered_at_ms: Some(1_700_000_000_013),
                child_resumed_at_ms: Some(1_700_000_000_020),
                to_child_resume_ms: Some(7),
                child_run_ms: Some(120),
                cleanup_ms: Some(2),
            }),
            interpreter_startup_separable: false,
        };
        let outcome = ExecOutcome {
            media: Default::default(),
            ok: true,
            exit_code: Some(0),
            timed_out: false,
            memory_limit_hit: false,
            cancelled: false,
            killed: false,
            kill_reason: None,
            peak_memory_mb: Some(27.4),
            command_started: true,
            may_have_started: true,
            duration_ms: 130,
            queue_wait_ms: 0,
            error_type: None,
            error_message: None,
            retry_after_ms: None,
            admission_decision: None,
            admission_diagnostic: None,
            admission_structured: None,
            delivery: Some(base_delivery(DeliveryMode::Inline, true)),
            timing: Some(timing),
        };
        let out = outcome.into_tool_output().into_mcp_result();
        let text = out["content"][0]["text"].as_str().unwrap_or("");
        assert!(text.starts_with("✅ 成功 | 执行 130ms | 排队 0ms | 内存峰值 27MB"));
        assert!(!text.contains("含停止等待"));
        assert!(!text.contains("exec-aabbccddeeff"));
        assert_eq!(out["structuredContent"]["timing"]["traceId"], json!("exec-aabbccddeeff"));
        assert_eq!(out["structuredContent"]["timing"]["processRunMs"], json!(130));
        assert_eq!(out["structuredContent"]["timing"]["stopWaitMs"], json!(0));
        assert_eq!(out["structuredContent"]["timing"]["outputCollectMs"], json!(18));
        assert_eq!(out["structuredContent"]["timing"]["runnerDetail"]["childPid"], json!(24680));
        assert_eq!(out["structuredContent"]["timing"]["runnerDetail"]["toChildResumeMs"], json!(7));
        assert_eq!(out["structuredContent"]["timing"]["interpreterStartupSeparable"], json!(false));
    }

    #[test]
    fn timeout_headline_notes_stop_wait_briefly_and_preserves_non_overlapping_segments() {
        let timing = ExecTiming {
            trace_id: "exec-112233445566".to_string(),
            received_at_ms: 1_700_000_000_000,
            runner_spawned_at_ms: Some(1_700_000_000_010),
            ready_at_ms: 1_700_000_016_250,
            dispatch_ms: Some(1),
            preflight_ms: Some(2),
            admission_wait_ms: Some(0),
            prepare_ms: Some(5),
            runner_spawn_ms: Some(2),
            process_run_ms: Some(16_000),
            stop_wait_ms: Some(210),
            output_collect_ms: Some(30),
            total_ms: 16_250,
            runner_detail: Some(ExecRunnerTiming {
                child_pid: Some(35791),
                entered_at_ms: Some(1_700_000_000_011),
                child_resumed_at_ms: Some(1_700_000_000_016),
                to_child_resume_ms: Some(5),
                child_run_ms: Some(16_150),
                cleanup_ms: Some(35),
            }),
            interpreter_startup_separable: false,
        };
        let outcome = ExecOutcome {
            media: Default::default(),
            ok: false,
            exit_code: None,
            timed_out: true,
            memory_limit_hit: false,
            cancelled: false,
            killed: true,
            kill_reason: Some("timeout".to_string()),
            peak_memory_mb: Some(45.0),
            command_started: true,
            may_have_started: true,
            duration_ms: 16_210,
            queue_wait_ms: 0,
            error_type: Some("execution_timeout".to_string()),
            error_message: Some("命令执行超过 16000ms 超时上限并已终止".to_string()),
            retry_after_ms: None,
            admission_decision: None,
            admission_diagnostic: None,
            admission_structured: None,
            delivery: Some(base_delivery(DeliveryMode::Inline, false)),
            timing: Some(timing),
        };
        let out = outcome.into_tool_output().into_mcp_result();
        let text = out["content"][0]["text"].as_str().unwrap_or("");
        assert!(text.contains("执行 16.2s（含停止等待 210ms）"), "unexpected timeout text: {text}");
        assert_eq!(out["structuredContent"]["timing"]["processRunMs"], json!(16_000));
        assert_eq!(out["structuredContent"]["timing"]["stopWaitMs"], json!(210));
        assert_eq!(out["structuredContent"]["timing"]["outputCollectMs"], json!(30));
        assert_eq!(out["structuredContent"]["timing"]["runnerDetail"]["cleanupMs"], json!(35));
    }

    #[test]
    fn failed_or_non_inline_outcome_preserves_full_diagnostic_fields() {
        let failed = ExecOutcome {
            media: Default::default(),
            ok: false,
            exit_code: Some(7),
            timed_out: false,
            memory_limit_hit: false,
            cancelled: false,
            killed: false,
            kill_reason: None,
            peak_memory_mb: Some(15.0),
            command_started: true,
            may_have_started: true,
            duration_ms: 88,
            queue_wait_ms: 0,
            error_type: None,
            error_message: None,
            retry_after_ms: None,
            admission_decision: None,
            admission_diagnostic: None,
            admission_structured: None,
            delivery: Some(base_delivery(DeliveryMode::Inline, true)),
            timing: None,
        };
        let sc_fail = failed.to_structured_json();
        assert_eq!(sc_fail["ok"], json!(false));
        assert_eq!(sc_fail["exitCode"], json!(7));
        assert!(sc_fail.get("delivery").is_some());
        assert_eq!(sc_fail["error"]["code"], json!("non_zero_exit"));

        let file_delivered = ExecOutcome {
            ok: true,
            exit_code: Some(0),
            delivery: Some(base_delivery(DeliveryMode::File, true)),
            ..failed
        };
        let sc_file = file_delivered.to_structured_json();
        assert_eq!(sc_file["ok"], json!(true));
        assert_eq!(sc_file["delivery"]["mode"], json!("file"));
    }

    #[test]
    fn unquoted_shell_chain_ignores_quoted_literals_and_detects_real_chains() {
        assert!(!has_unquoted_shell_chain("Select-String -Pattern 'a && b' file.txt"));
        assert!(!has_unquoted_shell_chain("python -c \"print('a || b')\""));
        assert!(!has_unquoted_shell_chain("Write-Host \"a `\"&&`\" b\""));
        assert!(!has_unquoted_shell_chain("Write-Host 'it''s a && b'"));
        assert!(!has_unquoted_shell_chain("Get-ChildItem | Select-Object Name"));
        assert!(!has_unquoted_shell_chain("Write-Host '中文 && 测试'"));
        assert!(!has_unquoted_shell_chain("Select-String -Path \"C:\\Users\\Demo\\\" -Pattern \"a && b\""));
        assert!(!has_unquoted_shell_chain("Get-ChildItem # check a && b"));

        assert!(has_unquoted_shell_chain("git status && git diff"));
        assert!(has_unquoted_shell_chain("test -f a || echo missing"));
        assert!(has_unquoted_shell_chain("echo \"a && b\" && echo ok"));
        assert!(has_unquoted_shell_chain("echo 'a || b' || echo fallback"));
        assert!(has_unquoted_shell_chain("dir \"C:\\temp\\\" && echo ok"));
        assert!(has_unquoted_shell_chain("echo 'C:\\dir\\' && echo ok"));
    }

    #[test]
    fn powershell_cmdlet_prefix_stays_on_powershell_without_unquoted_chain() {
        for cmd in [
            "Get-ChildItem",
            "  set-location C:\\temp",
            "Select-String -Pattern 'a && b' Cargo.toml",
            "Select-String -Path \"C:\\temp\\\" -Pattern \"a && b\"",
            "Test-Path Cargo.toml",
            "New-Item -ItemType Directory demo",
            "Remove-Item demo",
            "Where-Object { $_.Name -like 'a||b' }",
            "ForEach-Object { $_ }",
            "Get-ChildItem # comment with a && b",
        ] {
            assert!(!should_use_cmd_shell(cmd), "expected PowerShell route: {cmd}");
        }
        assert!(should_use_cmd_shell("echo a && echo b"));
        assert!(should_use_cmd_shell("dir \"C:\\temp\\\" && echo ok"));
    }

    #[test]
    fn wrap_powershell_command_propagates_exit_code_and_handles_trailing_comments() {
        let wrapped = wrap_powershell_command("cmd /c exit 7 # trailing comment");
        assert!(wrapped.contains("[System.Text.UTF8Encoding]::new($false)"));
        assert!(wrapped.contains("\ncmd /c exit 7 # trailing comment\n"));
        assert!(wrapped.contains("Test-Path Variable:LASTEXITCODE"));
        let ok_idx = wrapped
            .find("if (-not $__sb_ok)")
            .expect("must gate exit override on $? so recovered pipelines stay exit 0");
        let ec_idx = wrapped
            .find("if ($null -ne $__sb_ec -and $__sb_ec -ne 0) { exit $__sb_ec }")
            .expect("must propagate native LASTEXITCODE when $? is false");
        assert!(ok_idx < ec_idx, "$? gate must wrap LASTEXITCODE check");
    }

    #[test]
    fn normalize_windows_exec_env_injects_ephemeral_job_marker() {
        let mut raw = std::collections::HashMap::new();
        raw.insert("PYTHONUTF8".to_string(), "1".to_string());
        raw.insert("sandbox_ephemeral_job".to_string(), "0".to_string());
        let normalized = normalize_windows_exec_env(raw, None);
        assert_eq!(
            normalized.get("SANDBOX_EPHEMERAL_JOB").map(String::as_str),
            Some("1")
        );
        assert!(normalized.get("sandbox_ephemeral_job").is_none());
        assert!(normalized.get("PYTHONUTF8").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn auto_command_payload_routes_quoted_ops_to_powershell_and_chains_to_cmd() {
        let cfg = SandboxConfig::from_env();
        let (ps_payload, _g1) = build_launch_payload(
            &cfg,
            None,
            Some("Select-String -Pattern 'a && b' Cargo.toml"),
            None,
            "python",
        )
        .expect("quoted && command should build");
        match ps_payload {
            LaunchPayload::Direct(exe, args) => {
                assert_eq!(exe, "powershell");
                assert!(args
                    .last()
                    .is_some_and(|s| s.contains("$__sb_ok = $?; $__sb_ec = if (Test-Path Variable:LASTEXITCODE)")));
            }
            LaunchPayload::Shell(s) => panic!("expected PowerShell, got cmd shell: {s}"),
        }

        let (cmd_payload, _g2) = build_launch_payload(
            &cfg,
            None,
            Some("echo first && echo second"),
            None,
            "python",
        )
        .expect("unquoted && command should build");
        match cmd_payload {
            LaunchPayload::Shell(s) => assert!(s.contains("echo first && echo second")),
            LaunchPayload::Direct(exe, _) => panic!("expected cmd shell, got direct {exe}"),
        }
    }
}
