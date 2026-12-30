//! `sandbox_batch` 原生 Rust 实现 — 多任务并发受控执行。
//!
//! 关键约束：
//! - 使用 `tokio::sync::Semaphore` 控制并发度（`maxParallel` 默认 3，上限 8；`parallel=false` 时串行）；
//! - 维护本次 batch 局部并发内存预算 `maxTotalMemoryMB`（默认 768，上限 4096），超限报错明确区分局部限制与整机内存；
//! - 各子任务复用 `exec::execute_single`，并按任务数平分响应字节预算（共享 `ctx.config.hard_response_bytes` 防合并突破 1MiB）；
//! - 常规业务错误走 `ToolCallOutput::business_error`（不打 `isError: true`）。

use parking_lot::Mutex as SyncMutex;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{Notify, Semaphore};

use crate::app::AppContext;
use crate::config::{read_env_u64, DEFAULT_METADATA_RESERVE_BYTES, MIN_PROCESS_TREE_MEMORY_MB};
use crate::mcp::ToolCallOutput;
use crate::tools::exec::{
    self, delivery_mode_str, format_elapsed_ms, parse_exact_u64, parse_non_negative_u64,
    wait_for_atomic_true, ExecOutcome, ExecParams,
};
use crate::tools::ToolCallContext;

const MAX_BATCH_TASKS: usize = 20;
const DEFAULT_MAX_PARALLEL: usize = 3;
const HARD_MAX_PARALLEL: usize = 8;
const DEFAULT_MAX_TOTAL_MEMORY_MB: u64 = 768;
const MIN_MAX_TOTAL_MEMORY_MB: u64 = 64;
const HARD_MAX_TOTAL_MEMORY_MB: u64 = 4096;

/// 本次 batch 内部的局部并发内存预算协调器（不是整机水位，仅限本次 batch 内部并发排队）。
struct LocalMemoryBudget {
    limit_mb: u64,
    used_mb: SyncMutex<u64>,
    notify: Notify,
}

struct LocalMemoryGuard {
    budget: Arc<LocalMemoryBudget>,
    reserved_mb: u64,
}

impl Drop for LocalMemoryGuard {
    fn drop(&mut self) {
        {
            let mut used = self.budget.used_mb.lock();
            *used = used.saturating_sub(self.reserved_mb);
        }
        self.budget.notify.notify_waiters();
    }
}

impl LocalMemoryBudget {
    fn new(limit_mb: u64) -> Arc<Self> {
        Arc::new(Self {
            limit_mb,
            used_mb: SyncMutex::new(0),
            notify: Notify::new(),
        })
    }

    async fn acquire(
        self: &Arc<Self>,
        amount_mb: u64,
        cancelled: &Arc<AtomicBool>,
    ) -> Option<LocalMemoryGuard> {
        loop {
            if cancelled.load(Ordering::Acquire) {
                return None;
            }
            // 先注册并 enable 通知再检查条件，避免 notify_waiters 丢失唤醒导致永久挂起
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut used = self.used_mb.lock();
                if used.saturating_add(amount_mb) <= self.limit_mb {
                    *used = used.saturating_add(amount_mb);
                    return Some(LocalMemoryGuard {
                        budget: Arc::clone(self),
                        reserved_mb: amount_mb,
                    });
                }
            }
            tokio::select! {
                biased;
                _ = wait_for_atomic_true(cancelled) => return None,
                _ = notified.as_mut() => {}
            }
        }
    }
}

enum PreparedTask {
    Ready {
        index: usize,
        params: ExecParams,
        reservation_mb: u64,
    },
    PreFailed {
        index: usize,
        outcome: ExecOutcome,
    },
}

/// 按实际并发度（而非总任务数）均分默认单任务内存硬上限，避免大批串行/低并发任务被误压到 64MB。
fn compute_per_task_mem_default(
    max_total_memory_mb: u64,
    parallel: bool,
    effective_max_parallel: usize,
    process_tree_max_memory_mb: u64,
) -> u64 {
    let concurrency = if parallel {
        effective_max_parallel.max(1)
    } else {
        1
    };
    let upper = process_tree_max_memory_mb.max(MIN_PROCESS_TREE_MEMORY_MB);
    (max_total_memory_mb / concurrency as u64)
        .clamp(64, 256)
        .clamp(MIN_PROCESS_TREE_MEMORY_MB, upper)
}

/// `sandbox_batch` 工具统一入口。
pub async fn handle(
    ctx: &Arc<AppContext>,
    args: Value,
    call_ctx: &ToolCallContext,
) -> ToolCallOutput {
    let batch_start = Instant::now();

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

    let tasks_raw = match args.get("tasks").and_then(|v| v.as_array()) {
        Some(arr) if !arr.is_empty() && arr.len() <= MAX_BATCH_TASKS => arr,
        Some(arr) if arr.is_empty() => {
            return invalid(
                "tasks 不能为空，至少需要提供 1 个任务".to_string(),
                Some("请在 tasks 数组中提供 1～20 个任务对象"),
            );
        }
        Some(arr) => {
            return invalid(
                format!(
                    "tasks 数量超出上限：当前 {} 个，单次最多支持 {} 个任务",
                    arr.len(),
                    MAX_BATCH_TASKS
                ),
                Some("请分批调用 sandbox_batch"),
            );
        }
        None => {
            return invalid(
                "缺少必需参数 tasks（非空数组）".to_string(),
                Some("请传入 tasks: [{ code | command, ... }]"),
            );
        }
    };

    let parallel = match args.get("parallel") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(b)) => *b,
        Some(_) => return invalid("parallel 必须是布尔值".to_string(), None),
    };

    let requested_max_parallel = match args.get("maxParallel") {
        None | Some(Value::Null) => DEFAULT_MAX_PARALLEL,
        Some(v) => match parse_exact_u64(v) {
            Some(n) if n >= 1 => (n as usize).min(HARD_MAX_PARALLEL),
            _ => {
                return invalid(
                    format!("maxParallel 必须是 >= 1 的整数（服务端上限 {HARD_MAX_PARALLEL}）"),
                    None,
                )
            }
        },
    };
    let effective_max_parallel = if parallel { requested_max_parallel } else { 1 };

    let max_total_memory_mb = match args.get("maxTotalMemoryMB") {
        None | Some(Value::Null) => DEFAULT_MAX_TOTAL_MEMORY_MB,
        Some(v) => match parse_exact_u64(v) {
            Some(m) if (MIN_MAX_TOTAL_MEMORY_MB..=HARD_MAX_TOTAL_MEMORY_MB).contains(&m) => m,
            _ => {
                return ToolCallOutput::business_error(
                    "batch_local_memory_limit_invalid",
                    format!(
                        "maxTotalMemoryMB 必须在 {}～{} MB 之间（这是本次 batch 的局部并发内存预算上限，不是整机内存不足）",
                        MIN_MAX_TOTAL_MEMORY_MB, HARD_MAX_TOTAL_MEMORY_MB
                    ),
                    false,
                    Some("可调整 maxTotalMemoryMB（默认 768，上限 4096）"),
                    Some(json!({
                        "commandStarted": false,
                        "mayHaveStarted": false,
                        "errorType": "batch_local_memory_limit_invalid",
                    })),
                )
            }
        },
    };

    let default_admission_budget_ms = read_env_u64("SANDBOX_ADMISSION_WAIT_MAX_MS", 10_000, 0, 10_000);
    let top_admission_budget_ms = match args.get("admissionBudgetMs") {
        None | Some(Value::Null) => default_admission_budget_ms,
        Some(v) => match parse_non_negative_u64(v) {
            Some(ms) => ms.min(10_000),
            None => return invalid("admissionBudgetMs 必须是 0～10000 的数字".to_string(), None),
        },
    };

    let top_retry_attempt = match args.get("retryAttempt") {
        None | Some(Value::Null) => 0u32,
        Some(v) => match parse_exact_u64(v) {
            Some(n) if n <= 4 => n as u32,
            _ => return invalid("retryAttempt 必须是 0～4 的整数".to_string(), None),
        },
    };

    let task_count = tasks_raw.len();
    let per_task_mem_default = compute_per_task_mem_default(
        max_total_memory_mb,
        parallel,
        effective_max_parallel,
        ctx.config.process_tree_max_memory_mb,
    );

    // 按任务数平分共享响应字节预算（扣除顶层元数据与安全裕量，并补偿 deliver_output 内部减去的 DEFAULT_METADATA_RESERVE_BYTES）
    let media_task_count = tasks_raw
        .iter()
        .filter(|item| {
            item.as_object().is_some_and(|obj| match obj.get("media") {
                Some(Value::Bool(b)) => *b,
                None => crate::media::requested(
                    obj.get("code").and_then(Value::as_str),
                    obj.get("command").and_then(Value::as_str),
                ),
                _ => false,
            })
        })
        .count();
    let any_media = media_task_count > 0;
    let shared_inline_pool = if any_media && ctx.config.hard_response_bytes >= 256 * 1024 {
        // 当批量包含媒体任务时为整批媒体保留充足响应池，避免兄弟纯文本任务占满空间挤掉媒体组
        (ctx.config.hard_response_bytes / 4)
            .saturating_sub(DEFAULT_METADATA_RESERVE_BYTES.saturating_add(16 * 1024))
    } else {
        ctx.config
            .hard_response_bytes
            .saturating_sub(DEFAULT_METADATA_RESERVE_BYTES.saturating_add(64 * 1024))
    };
    let per_task_inline_budget = (shared_inline_pool / task_count).max(1024);
    let per_task_response_budget = per_task_inline_budget
        .saturating_add(DEFAULT_METADATA_RESERVE_BYTES)
        .min(ctx.config.hard_response_bytes);

    let make_early_batch_timing = || exec::ExecTiming {
        trace_id: exec::ExecTiming::new_trace_id(),
        received_at_ms: crate::win_job::now_epoch_ms(),
        runner_spawned_at_ms: None,
        ready_at_ms: crate::win_job::now_epoch_ms(),
        dispatch_ms: Some(0),
        preflight_ms: Some(0),
        admission_wait_ms: None,
        prepare_ms: None,
        runner_spawn_ms: None,
        process_run_ms: None,
        stop_wait_ms: None,
        output_collect_ms: None,
        total_ms: 0,
        runner_detail: None,
        interpreter_startup_separable: false,
    };

    let mut prepared: Vec<PreparedTask> = Vec::with_capacity(task_count);
    for (idx, item) in tasks_raw.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            prepared.push(PreparedTask::PreFailed {
                index: idx,
                outcome: ExecOutcome::pre_start_error(
                    "invalid_arguments",
                    format!("任务 #{idx} 必须是 JSON 对象"),
                    0,
                )
                .with_timing(make_early_batch_timing()),
            });
            continue;
        };

        // 将顶层 admissionBudgetMs / retryAttempt 合并到未显式覆盖的子任务
        let mut merged = obj.clone();
        merged
            .entry("admissionBudgetMs".to_string())
            .or_insert_with(|| json!(top_admission_budget_ms));
        merged
            .entry("retryAttempt".to_string())
            .or_insert_with(|| json!(top_retry_attempt));

        let mut params = match exec::parse_exec_params(
            &Value::Object(merged),
            &ctx.config,
            Some(per_task_mem_default),
        ) {
            Ok(p) => p,
            Err(err_out) => {
                let msg = err_out
                    .structured
                    .as_ref()
                    .and_then(|s| s.get("error"))
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .unwrap_or("参数校验失败")
                    .to_string();
                prepared.push(PreparedTask::PreFailed {
                    index: idx,
                    outcome: ExecOutcome::pre_start_error(
                        "invalid_arguments",
                        format!("任务 #{idx} 参数错误: {msg}"),
                        0,
                    )
                    .with_timing(make_early_batch_timing()),
                });
                continue;
            }
        };

        let reservation_mb = ctx
            .admission
            .derive_memory_request_mb(params.max_memory_mb, params.memory_request_mb);

        // 局部预算硬校验：单项预计请求不得大于 batch maxTotalMemoryMB（明确提示不冒充系统缺内存）
        if reservation_mb > max_total_memory_mb {
            return ToolCallOutput::business_error(
                "batch_local_memory_limit_exceeded",
                format!(
                    "任务 #{idx} 启动预计内存 {}MB 超过本次 batch 局部预算 maxTotalMemoryMB={}MB（这是本次 batch 的局部并发预算限制，不代表整机系统内存不足）",
                    reservation_mb, max_total_memory_mb
                ),
                false,
                Some("请提高 maxTotalMemoryMB（最高 4096MB）、降低该项 maxMemoryMB/memoryRequestMB，或拆分为单独 sandbox_exec 调用"),
                Some(json!({
                    "commandStarted": false,
                    "mayHaveStarted": false,
                    "errorType": "batch_local_memory_limit_exceeded",
                    "taskIndex": idx,
                    "taskReservationMB": reservation_mb,
                    "maxTotalMemoryMB": max_total_memory_mb,
                })),
            );
        }

        // 收紧每项响应字节预算和内联字符预算，确保整批汇总不突破 1MiB；
        // 媒体子项仅在彼此之间均分 WAV 偏好预算（保留整包单次 encode_limit，不压死单条长片）。
        params.response_byte_budget = Some(per_task_response_budget);
        if params.media {
            params.media_share_count = media_task_count.max(1);
        }
        let capped_chars = params
            .max_output
            .map_or(per_task_inline_budget, |m| m.min(per_task_inline_budget))
            .max(100);
        params.max_output = Some(capped_chars);

        prepared.push(PreparedTask::Ready {
            index: idx,
            params,
            reservation_mb,
        });
    }

    // 并发执行：Semaphore 控制 maxParallel，LocalMemoryBudget 控制同时运行子任务的总预计内存 <= maxTotalMemoryMB
    let semaphore = Arc::new(Semaphore::new(effective_max_parallel));
    let local_budget = LocalMemoryBudget::new(max_total_memory_mb);
    let mut handles = Vec::with_capacity(task_count);

    for task in prepared {
        match task {
            PreparedTask::PreFailed { index, outcome } => {
                handles.push(tokio::spawn(async move { (index, outcome) }));
            }
            PreparedTask::Ready {
                index,
                params,
                reservation_mb,
            } => {
                let ctx_c = Arc::clone(ctx);
                let sem_c = Arc::clone(&semaphore);
                let budget_c = Arc::clone(&local_budget);
                let mut child_call_ctx = ToolCallContext {
                    owner_id: call_ctx.owner_id.clone(),
                    meta: call_ctx.meta.clone(),
                    cancelled: Arc::clone(&call_ctx.cancelled),
                    progress: call_ctx.progress.clone(),
                    received_at: call_ctx.received_at,
                    received_at_ms: call_ctx.received_at_ms,
                };
                handles.push(tokio::spawn(async move {
                    let early_timing = || {
                        let now_ms = crate::win_job::now_epoch_ms();
                        exec::ExecTiming {
                            trace_id: exec::ExecTiming::new_trace_id(),
                            received_at_ms: now_ms,
                            runner_spawned_at_ms: None,
                            ready_at_ms: now_ms,
                            dispatch_ms: Some(0),
                            preflight_ms: Some(0),
                            admission_wait_ms: None,
                            prepare_ms: None,
                            runner_spawn_ms: None,
                            process_run_ms: None,
                            stop_wait_ms: None,
                            output_collect_ms: None,
                            total_ms: 0,
                            runner_detail: None,
                            interpreter_startup_separable: false,
                        }
                    };
                    if child_call_ctx.cancelled.load(Ordering::Acquire) {
                        return (index, ExecOutcome::cancelled_before_start(0).with_timing(early_timing()));
                    }
                    // 获取并发槽位（可取消）
                    let permit = tokio::select! {
                        biased;
                        _ = wait_for_atomic_true(&child_call_ctx.cancelled) => {
                            return (index, ExecOutcome::cancelled_before_start(0).with_timing(early_timing()));
                        }
                        res = sem_c.acquire_owned() => match res {
                            Ok(p) => p,
                            Err(_) => return (
                                index,
                                ExecOutcome::pre_start_error("batch_aborted", "批量并发调度器已关闭", 0)
                                    .with_timing(early_timing()),
                            ),
                        }
                    };

                    // 获取本次 batch 局部内存预算（可取消）
                    let Some(mem_guard) = budget_c.acquire(reservation_mb, &child_call_ctx.cancelled).await else {
                        drop(permit);
                        return (index, ExecOutcome::cancelled_before_start(0).with_timing(early_timing()));
                    };

                    // 刷新子任务自身计时起点，避免将 batch 局部排队误记入框架 dispatchMs
                    child_call_ctx.received_at = Instant::now();
                    child_call_ctx.received_at_ms = crate::win_job::now_epoch_ms();
                    let outcome = exec::execute_single(&ctx_c, params, &child_call_ctx).await;
                    drop(mem_guard);
                    drop(permit);
                    (index, outcome)
                }));
            }
        }
    }

    let mut results: Vec<(usize, ExecOutcome)> = Vec::with_capacity(task_count);
    for (fallback_idx, handle) in handles.into_iter().enumerate() {
        match handle.await {
            Ok(pair) => results.push(pair),
            Err(join_err) => {
                results.push((
                    fallback_idx,
                    ExecOutcome::pre_start_error(
                        "batch_task_panicked",
                        format!("子任务协程异常退出: {join_err}"),
                        0,
                    )
                    .with_timing(make_early_batch_timing()),
                ));
            }
        }
    }
    results.sort_by_key(|(idx, _)| *idx);

    let total_duration_ms = batch_start.elapsed().as_millis() as u64;
    let succeeded = results.iter().filter(|(_, r)| r.ok).count();
    let failed = results.len().saturating_sub(succeeded);
    let all_ok = failed == 0;

    // 汇总 Markdown
    let mut parts: Vec<String> = Vec::new();
    let overall_icon = if all_ok { "✅" } else { "❌" };
    parts.push(format!(
        "{overall_icon} 批量执行完成: {} 个任务（成功 {succeeded} / 失败 {failed}） | 总耗时 {} | 并发上限 {} | 局部内存预算 {}MB",
        results.len(),
        format_elapsed_ms(total_duration_ms),
        effective_max_parallel,
        max_total_memory_mb
    ));
    parts.push(String::new());

    let mut structured_tasks: Vec<Value> = Vec::with_capacity(results.len());
    for (idx, r) in &results {
        let icon = if r.ok {
            "✅"
        } else if r.memory_limit_hit {
            "💀"
        } else if r.timed_out {
            "⏱️"
        } else if r.cancelled {
            "⏹️"
        } else {
            "❌"
        };
        let status_label = if r.ok {
            "成功".to_string()
        } else if r.memory_limit_hit {
            "内存超限".to_string()
        } else if r.timed_out {
            format!("execution_timeout（{}）", r.start_note())
        } else if r.cancelled {
            format!("已取消（{}）", r.start_note())
        } else if let Some(ref et) = r.error_type {
            format!("{et}（{}）", r.start_note())
        } else if let Some(code) = r.exit_code {
            format!("失败 (exit {code})")
        } else {
            "失败".to_string()
        };
        let peak = match r.peak_memory_rounded() {
            Some(mb) => format!("{mb}MB"),
            None => "未取得可信样本".to_string(),
        };

        parts.push(format!(
            "--- 任务 #{idx} {icon} {status_label} | 执行 {} | 排队 {}ms | 内存峰值 {peak} ---",
            format_elapsed_ms(r.duration_ms),
            r.queue_wait_ms
        ));

        if let Some(ref diag) = r.admission_diagnostic {
            parts.push(diag.clone());
        } else if let Some(ref msg) = r.error_message {
            if !msg.trim().is_empty() && !r.ok {
                parts.push(format!("⚠️ {msg}"));
            }
        }

        if let Some(ref delivered) = r.delivery {
            if !delivered.stdout_text.is_empty() {
                parts.push(delivered.stdout_text.clone());
            }
            if !delivered.stderr_text.is_empty() {
                parts.push(format!("⚠️ stderr:\n{}", delivered.stderr_text));
            }
            if let Some(ref art) = delivered.artifact {
                parts.push(format!(
                    "📦 {} artifact={} manifest={} expires={}",
                    delivery_mode_str(delivered.mode),
                    art.artifact_id,
                    art.manifest_path,
                    art.expires_at
                ));
                parts.push(format!(
                    "   stdout: {} bytes / sha256={} | stderr: {} bytes / sha256={}",
                    delivered.stdout_stats.raw_bytes,
                    delivered.stdout_stats.sha256,
                    delivered.stderr_stats.raw_bytes,
                    delivered.stderr_stats.sha256
                ));
            }
        }
        parts.push(String::new());

        let mut task_json = r.to_structured_json();
        if let Some(map) = task_json.as_object_mut() {
            map.insert("index".to_string(), json!(idx));
        }
        structured_tasks.push(task_json);
    }

    let sc = if all_ok {
        json!({
            "ok": true,
            "total": results.len(),
            "succeeded": succeeded,
            "failed": failed,
            "durationMs": total_duration_ms,
            "tasks": structured_tasks,
        })
    } else {
        json!({
            "ok": false,
            "total": results.len(),
            "succeeded": succeeded,
            "failed": failed,
            "durationMs": total_duration_ms,
            "parallel": parallel,
            "maxParallel": effective_max_parallel,
            "maxTotalMemoryMB": max_total_memory_mb,
            "perTaskInlineBudgetBytes": per_task_inline_budget,
            "tasks": structured_tasks,
            "error": {
                "code": "batch_partial_or_all_failed",
                "message": format!("批量任务有 {failed}/{} 项未成功，请核对逐项状态", results.len()),
                "retryable": false,
            },
        })
    };

    let mut media = crate::media::Media::default();
    for (index, result) in results {
        media.extend_task(result.media, index);
    }
    ToolCallOutput::ok(parts.join("\n").trim_end().to_string(), Some(sc)).with_media(media)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::SandboxConfig;

    #[test]
    fn serial_twelve_tasks_keep_256mb_default_memory() {
        let per_task = compute_per_task_mem_default(DEFAULT_MAX_TOTAL_MEMORY_MB, false, 1, 4096);
        assert_eq!(per_task, 256);

        let mut cfg = SandboxConfig::from_env();
        cfg.process_tree_max_memory_mb = 4096;
        let params = exec::parse_exec_params(
            &json!({ "command": "echo ok" }),
            &cfg,
            Some(per_task),
        )
        .expect("batch child params should parse");
        assert_eq!(params.max_memory_mb, 256);
    }

    #[test]
    fn parallel_three_concurrency_at_768mb_keeps_256mb_default_memory() {
        let per_task = compute_per_task_mem_default(768, true, 3, 4096);
        assert_eq!(per_task, 256);
    }

    #[test]
    fn high_concurrency_and_low_cap_respect_clamp_bounds() {
        // 8 并发共享 768MB -> 每任务默认 96MB
        assert_eq!(compute_per_task_mem_default(768, true, 8, 4096), 96);
        // 8 并发共享 256MB -> 均分 32MB，受下限 64MB 保护
        assert_eq!(compute_per_task_mem_default(256, true, 8, 4096), 64);
        // 服务端硬上限低于 256MB 时受服务端硬上限约束
        assert_eq!(compute_per_task_mem_default(768, true, 3, 128), 128);
        // 即使 parallel=true 且传入 0 并发度，也安全按 1 处理不除零
        assert_eq!(compute_per_task_mem_default(768, true, 0, 4096), 256);
    }
}
