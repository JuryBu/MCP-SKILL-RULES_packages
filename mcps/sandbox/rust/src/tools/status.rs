//! `sandbox_status` 原生实现（overview / envs / gpu / gc）。
//!
//! 关键边界：
//! - `overview` / `envs` / `gpu` 与默认 `gc` 全部在 Rust 主进程原生完成，**零唤醒 Node 冷桥**；
//! - 仅 `action == "gc"` 且 `gcScope == "council"` 时经 `call_cold_bridge` 透传给按需冷桥，
//!   完整保留 `dryRun`/`apply`/`restore`/`purge` 与 `quarantineId` 兼容；
//! - 默认 `gc` 绝不删除缺失或损坏 `manifest.json` 的历史输出 artifact 目录。

use regex::Regex;
use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use crate::admission::{AdmissionMode, PressureLevel};
use crate::app::AppContext;
use crate::config::{read_env_u64, DEFAULT_TOOL_MEMORY_MB, MIN_PROCESS_TREE_MEMORY_MB};
use crate::env::detect_environment;
use crate::mcp::ToolCallOutput;
use crate::output::{cleanup_expired_artifacts, format_bytes, stat_output_artifacts};
use crate::startup_scan::{
    cleanup_expired_temp_files, scan_bg_task_summary, stat_temp_files,
};
use crate::tools::session::format_elapsed;
use crate::tools::{call_cold_bridge, ToolCallContext};
use crate::win_job::query_system_memory_once;

const AGENT_SERVER_DESCRIPTOR_MAX_BYTES: u64 = 8192;

#[derive(Debug, Clone, PartialEq, Eq)]
struct AgentServerProbe {
    state: &'static str,
    descriptor_present: bool,
    pid: Option<u32>,
    pid_alive: Option<bool>,
    server_instance_id: Option<String>,
    server_instance_short_id: Option<String>,
    server_version: Option<String>,
    process_started_at: Option<String>,
    detail: Option<String>,
}

impl AgentServerProbe {
    fn offline() -> Self {
        Self {
            state: "offline",
            descriptor_present: false,
            pid: None,
            pid_alive: None,
            server_instance_id: None,
            server_instance_short_id: None,
            server_version: None,
            process_started_at: None,
            detail: None,
        }
    }

    fn invalid(reason: impl Into<String>) -> Self {
        Self {
            state: "descriptor_invalid",
            descriptor_present: true,
            pid: None,
            pid_alive: None,
            server_instance_id: None,
            server_instance_short_id: None,
            server_version: None,
            process_started_at: None,
            detail: Some(reason.into()),
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "source": "descriptor_probe",
            "liveRpcVerified": false,
            "state": self.state,
            "descriptorPresent": self.descriptor_present,
            "pid": self.pid,
            "pidAlive": self.pid_alive,
            "serverInstanceId": self.server_instance_id,
            "serverInstanceShortId": self.server_instance_short_id,
            "serverVersion": self.server_version,
            "processStartedAt": self.process_started_at,
            "detail": self.detail,
        })
    }
}

#[derive(Debug, Clone)]
struct GpuDeviceInfo {
    index: u32,
    name: String,
    driver_version: String,
    memory_total_mb: u64,
    memory_used_mb: u64,
    memory_free_mb: u64,
    utilization_gpu_pct: Option<u64>,
    temperature_c: Option<u64>,
}

#[derive(Debug, Clone)]
struct GpuProbeResult {
    cuda_version: Option<String>,
    gpus: Vec<GpuDeviceInfo>,
}

pub async fn handle(
    ctx: &Arc<AppContext>,
    args: Value,
    call_ctx: &ToolCallContext,
) -> ToolCallOutput {
    let action = match args.get("action") {
        None | Some(Value::Null) => "overview".to_string(),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                "overview".to_string()
            } else {
                trimmed.to_lowercase()
            }
        }
        Some(_) => {
            return ToolCallOutput::business_error(
                "invalid_arguments",
                "action 必须是字符串（overview/envs/gpu/gc）",
                false,
                None,
                None,
            );
        }
    };

    match action.as_str() {
        "overview" => handle_overview(ctx).await,
        "envs" => handle_envs().await,
        "gpu" => handle_gpu().await,
        "gc" => handle_gc(ctx, args, call_ctx).await,
        other => ToolCallOutput::business_error(
            "invalid_action",
            format!("未知操作: {other}"),
            false,
            Some("支持的 action: overview（默认）/ envs / gpu / gc"),
            None,
        ),
    }
}

async fn handle_overview(ctx: &Arc<AppContext>) -> ToolCallOutput {
    let cfg = ctx.config.clone();
    let launch_manager = Arc::clone(&ctx.launch_manager);
    let probe = tokio::task::spawn_blocking(move || {
        let env_info = detect_environment().clone();
        let bg_summary = scan_bg_task_summary(&cfg.bg_tasks_dir);
        let temp_stats = stat_temp_files(&cfg.temp_dir);
        let artifacts = stat_output_artifacts(&cfg);
        let cold_entry_ready = cfg
            .cold_worker_entry
            .file_name()
            .and_then(|n| n.to_str())
            == Some("cold-worker-entry.js")
            && cfg.cold_worker_entry.is_file();
        let fallback_mem = query_system_memory_once().ok();
        let agent_home = resolve_agent_home();
        let agent_server = probe_agent_server_descriptor(&agent_home);
        let launch_ev_probe = launch_manager.emitter_probe_summary();
        (
            env_info,
            bg_summary,
            temp_stats,
            artifacts,
            cold_entry_ready,
            fallback_mem,
            agent_server,
            launch_ev_probe,
        )
    })
    .await;

    let (
        env_info,
        bg_summary,
        (temp_count, temp_bytes),
        artifacts,
        cold_entry_ready,
        fallback_mem,
        agent_server,
        (launch_ev_ok, launch_ev_src, launch_ev_id, launch_ev_json),
    ) =
        match probe {
            Ok(v) => v,
            Err(e) => {
                return ToolCallOutput::business_error(
                    "status_probe_failed",
                    format!("采集系统状态失败: {e}"),
                    true,
                    None,
                    None,
                );
            }
        };

    let admission = ctx.admission.snapshot();
    let launch_stats = ctx.launch_manager.overview_stats();
    let session_limits = ctx.session_manager.limits();
    let active_sessions = ctx.session_manager.active_count();
    let max_sessions = ctx.session_manager.max_sessions();
    let session_list = ctx.session_manager.list_all_summaries();

    let mem_sample = admission.latest_sample.or(fallback_mem);
    let (mem_total_mb, mem_avail_mb, mem_used_mb, mem_used_pct) = match mem_sample {
        Some(s) => {
            let used = s.physical_total_mb.saturating_sub(s.physical_available_mb);
            let pct = if s.physical_total_mb > 0 {
                ((used as f64 / s.physical_total_mb as f64) * 100.0).round() as u64
            } else {
                0
            };
            (Some(s.physical_total_mb), Some(s.physical_available_mb), Some(used), Some(pct))
        }
        None => (None, None, None, None),
    };

    let mode_label = match admission.limits.admission_mode {
        AdmissionMode::Watermark => "实时水位（预留与总观测不设固定封顶）",
        AdmissionMode::Fixed => "显式固定额度（兼容 fixed）",
    };
    let mode_str = match admission.limits.admission_mode {
        AdmissionMode::Watermark => "watermark",
        AdmissionMode::Fixed => "fixed",
    };
    let pressure_str = match admission.pressure_level {
        PressureLevel::Green => "green",
        PressureLevel::Yellow => "yellow",
        PressureLevel::Red => "red",
    };

    let phys_avail_text = admission
        .latest_sample
        .map(|s| format!("{} MB", s.physical_available_mb))
        .unwrap_or_else(|| "未知".to_string());
    let commit_avail_text = admission
        .latest_sample
        .map(|s| format!("{} MB", s.commit_available_mb))
        .unwrap_or_else(|| "未知".to_string());
    let high_sig_text = admission
        .latest_sample
        .map(|s| if s.high_memory { "true" } else { "false" })
        .unwrap_or("未知");
    let low_sig_text = admission
        .latest_sample
        .map(|s| if s.low_memory { "true" } else { "false" })
        .unwrap_or("未知");
    let sample_age_text = admission
        .sample_age_ms
        .map(|ms| format!("{ms}ms"))
        .unwrap_or_else(|| "无样本".to_string());
    let recovery_text = if admission.recovery_failed {
        "失败（待后台重试）"
    } else if admission.recovery_pending {
        "进行中，暂停新执行"
    } else {
        "完成"
    };

    let codex_max_mb = read_env_u64(
        "SANDBOX_CODEX_MAX_MEMORY_MB",
        1536u64.min(ctx.config.process_tree_max_memory_mb),
        MIN_PROCESS_TREE_MEMORY_MB,
        ctx.config.process_tree_max_memory_mb,
    );
    let codex_req_key = if std::env::var_os("SANDBOX_CODEX_MEMORY_REQUEST_MB").is_some() {
        "SANDBOX_CODEX_MEMORY_REQUEST_MB"
    } else {
        "SANDBOX_CODEX_RESERVATION_MB"
    };
    let codex_req_mb = read_env_u64(
        codex_req_key,
        384u64.min(codex_max_mb),
        MIN_PROCESS_TREE_MEMORY_MB,
        codex_max_mb,
    );

    let cold = ctx.cold_bridge.status_snapshot();
    let cold_pid_text = cold
        .pid
        .map(|p| p.to_string())
        .unwrap_or_else(|| "-".to_string());
    let cold_status_line = if cold.running {
        format!(
            "运行中 | PID {cold_pid_text} | in-flight: {} | heldLeases: {} | 入口就绪: {} | 空闲回收: {}s",
            cold.in_flight,
            cold.held_leases,
            if cold_entry_ready { "是" } else { "否" },
            ctx.config.cold_worker_idle_secs
        )
    } else {
        format!(
            "未运行（零驻留，未唤醒） | PID: {cold_pid_text} | in-flight: {} | heldLeases: {} | 入口就绪: {} | 空闲回收: {}s",
            cold.in_flight,
            cold.held_leases,
            if cold_entry_ready { "是" } else { "否" },
            ctx.config.cold_worker_idle_secs
        )
    };

    let mut lines = vec![
        "🖥️ 沙箱系统状态".to_string(),
        String::new(),
        "系统资源:".to_string(),
        format!("  CPU: {} ({}线程)", env_info.cpu_brand, env_info.cpu_threads),
    ];

    if let (Some(total), Some(avail), Some(used), Some(pct)) =
        (mem_total_mb, mem_avail_mb, mem_used_mb, mem_used_pct)
    {
        lines.push(format!(
            "  内存: {}/{} ({}%) | 可用: {}",
            format_mb_as_gb(used),
            format_mb_as_gb(total),
            pct,
            format_mb_as_gb(avail)
        ));
    } else {
        lines.push("  内存: 未知".to_string());
    }
    if let Some(gpu) = &env_info.gpu_summary {
        lines.push(format!("  GPU: {gpu}"));
    }

    lines.push(String::new());
    lines.push("全局资源调度:".to_string());
    lines.push(format!("  模式: {mode_label}"));
    lines.push(format!(
        "  预估记账: {} MB | 启动待观测: {} MB | 活跃租约: {} | 等待: {}/{}",
        admission.active_reserved_mb,
        admission.startup_reserved_mb,
        admission.active_leases,
        admission.queued,
        admission.limits.max_queue_size
    ));
    lines.push(format!(
        "  实测进程树: {:.1} MB | 峰值预估: {} MB | 峰值等待: {}",
        admission.observed_memory_mb, admission.peak_reserved_mb, admission.peak_queued
    ));
    if admission.limits.admission_mode == AdmissionMode::Fixed {
        lines.push(format!(
            "  固定接纳/观测上限: {}/{} MB",
            admission.limits.admission_limit_mb, admission.limits.hard_limit_mb
        ));
    }
    lines.push(format!(
        "  压力等级: {} | 物理可用: {} | 临界底线: {} MB | 黄色线: {} MB",
        pressure_str,
        phys_avail_text,
        admission.limits.system_headroom_mb,
        admission.limits.yellow_physical_memory_mb
    ));
    lines.push(format!(
        "  提交余量: {} | 重任务目标: {} MB | 紧急底线: {} MB | Windows 高/低内存信号: {}/{}",
        commit_avail_text,
        admission.limits.commit_headroom_mb,
        admission.limits.commit_critical_floor_mb,
        high_sig_text,
        low_sig_text
    ));
    lines.push(format!(
        "  等待统计: 完成 {} | 超时 {} | 取消 {} | 平均 {}ms | 最长 {}ms",
        admission.wait_completed,
        admission.wait_timed_out,
        admission.wait_cancelled,
        admission.avg_wait_ms,
        admission.max_wait_ms
    ));
    lines.push(format!(
        "  启动观测窗口: {}ms | 压力样本最长有效: {}ms | 当前样本龄: {}",
        admission.limits.startup_observation_ms,
        admission.limits.pressure_sample_max_age_ms,
        sample_age_text
    ));
    lines.push(format!("  后台任务资源恢复: {recovery_text}"));
    lines.push(format!(
        "  脱离长任务 (launch): 运行中 {}/总计 {} | 恢复完成: {} | 启动前遗留全零记录: {}（原文件保留，不作为运行任务）",
        launch_stats.running_tasks,
        launch_stats.total_tasks,
        if launch_stats.recovery_done { "是" } else { "否" },
        launch_stats.legacy_zero_records
    ));
    let launch_ev_label = if launch_ev_ok {
        format!(
            "就绪 ({} · {})",
            launch_ev_src.unwrap_or("configured"),
            launch_ev_id.unwrap_or("antigravity:sandbox-launch")
        )
    } else {
        "未配置（仍可用 status/waitSeconds 查询）".to_string()
    };
    lines.push(format!("  脱离长任务终态事件: {launch_ev_label}"));
    lines.push(format!(
        "  后台任务 (bg-tasks): {}/{}（直读磁盘，零冷桥唤醒）",
        bg_summary.running, bg_summary.total
    ));

    lines.push(String::new());
    lines.push("工具内存配置:".to_string());
    lines.push(format!(
        "  单进程树允许上限: {} MB | 普通工具默认: {} MB",
        ctx.config.process_tree_max_memory_mb, DEFAULT_TOOL_MEMORY_MB
    ));
    lines.push(format!(
        "  Codex 默认: 请求 {} MB / 硬上限 {} MB",
        codex_req_mb, codex_max_mb
    ));
    lines.push(format!(
        "  Session 默认: {} MB | 合计请求额度: {} MB | 空闲超时: {} 分钟",
        session_limits.default_memory_mb,
        session_limits.max_total_memory_mb,
        (session_limits.idle_timeout_ms + 30_000) / 60_000
    ));

    lines.push(String::new());
    lines.push(format!("按需冷桥: {cold_status_line}"));
    lines.push(format!(
        "Agent Server: {}",
        format_agent_server_line(&agent_server)
    ));

    lines.push(String::new());
    lines.push(format!("活跃会话: {active_sessions}/{max_sessions}"));
    for s in &session_list {
        lines.push(format!(
            "  {} | owner={} | {} | {}MB | 运行 {} | 执行 {} 次",
            s.id,
            s.owner_id,
            s.language,
            s.memory_mb,
            format_elapsed(s.uptime_ms),
            s.exec_count
        ));
    }

    lines.push(String::new());
    lines.push(format!(
        "临时文件: {} 个 | {}",
        temp_count,
        format_bytes(temp_bytes)
    ));
    lines.push(format!(
        "输出 artifact: {} 个（完整 {} / 未完成 {} / 无效 {}）| payload {}",
        artifacts.runs,
        artifacts.complete,
        artifacts.incomplete,
        artifacts.invalid,
        format_bytes(artifacts.payload_bytes)
    ));
    let ttl_hours = artifacts.retention_ttl_ms as f64 / 3_600_000.0;
    let ttl_label = if (ttl_hours - ttl_hours.round()).abs() < 0.01 {
        format!("{:.0}", ttl_hours.round())
    } else {
        format!("{ttl_hours:.1}")
    };
    lines.push(format!(
        "输出保存: 完成后 {} 小时，到期由半小时清理任务处理",
        ttl_label
    ));
    if artifacts.invalid > 0 {
        lines.push(format!(
            "  {} 个旧输出缺少可读登记，已保留；已知输出 {}",
            artifacts.invalid,
            format_bytes(artifacts.invalid_payload_bytes)
        ));
        for (id, reason, _sz) in artifacts.invalid_artifacts.iter().take(5) {
            lines.push(format!("  {id}: {reason}"));
        }
        if artifacts.invalid > 5 {
            lines.push(format!(
                "  另有 {} 个，目录保留供核查",
                artifacts.invalid - 5
            ));
        }
    }

    let invalid_list_json: Vec<Value> = artifacts
        .invalid_artifacts
        .iter()
        .take(5)
        .map(|(id, reason, bytes)| {
            json!({
                "artifactId": id,
                "reason": reason,
                "bytes": bytes,
            })
        })
        .collect();

    let session_json: Vec<Value> = session_list
        .iter()
        .map(|s| {
            json!({
                "id": s.id,
                "ownerId": s.owner_id,
                "language": s.language,
                "memoryMB": s.memory_mb,
                "maxMemoryMB": s.max_memory_mb,
                "reservationMB": s.reservation_mb,
                "uptime": format_elapsed(s.uptime_ms),
                "uptimeMs": s.uptime_ms,
                "execCount": s.exec_count,
            })
        })
        .collect();

    let structured = json!({
        "ok": true,
        "action": "overview",
        "system": {
            "cpuBrand": env_info.cpu_brand,
            "cpuThreads": env_info.cpu_threads,
            "memoryTotalMB": mem_total_mb,
            "memoryAvailableMB": mem_avail_mb,
            "memoryUsedMB": mem_used_mb,
            "memoryUsedPercent": mem_used_pct,
            "gpuSummary": env_info.gpu_summary,
        },
        "admission": {
            "mode": mode_str,
            "pressureLevel": pressure_str,
            "activeReservedMB": admission.active_reserved_mb,
            "startupReservedMB": admission.startup_reserved_mb,
            "activeLeases": admission.active_leases,
            "queued": admission.queued,
            "maxQueueSize": admission.limits.max_queue_size,
            "observedMemoryMB": (admission.observed_memory_mb * 10.0).round() / 10.0,
            "peakReservedMB": admission.peak_reserved_mb,
            "peakQueued": admission.peak_queued,
            "sampleAgeMs": admission.sample_age_ms,
            "latestSample": admission.latest_sample,
            "limits": admission.limits,
            "wait": {
                "completed": admission.wait_completed,
                "timedOut": admission.wait_timed_out,
                "cancelled": admission.wait_cancelled,
                "avgMs": admission.avg_wait_ms,
                "maxMs": admission.max_wait_ms,
            },
            "recoveryPending": admission.recovery_pending,
            "recoveryFailed": admission.recovery_failed,
        },
        "launch": {
            "recoveryDone": launch_stats.recovery_done,
            "legacyZeroRecords": launch_stats.legacy_zero_records,
            "runningTasks": launch_stats.running_tasks,
            "totalTasks": launch_stats.total_tasks,
            "terminalEvents": launch_ev_json,
        },
        "backgroundTasks": {
            "running": bg_summary.running,
            "total": bg_summary.total,
        },
        "memoryConfig": {
            "processTreeMaxMemoryMB": ctx.config.process_tree_max_memory_mb,
            "defaultToolMemoryMB": DEFAULT_TOOL_MEMORY_MB,
            "codexDefaultRequestMB": codex_req_mb,
            "codexDefaultMaxMemoryMB": codex_max_mb,
            "sessionDefaultMemoryMB": session_limits.default_memory_mb,
            "sessionMaxTotalMemoryMB": session_limits.max_total_memory_mb,
            "sessionMaxCount": max_sessions,
            "sessionIdleTimeoutMs": session_limits.idle_timeout_ms,
        },
        "sessions": {
            "active": active_sessions,
            "max": max_sessions,
            "items": session_json,
        },
        "coldBridge": {
            "running": cold.running,
            "pid": cold.pid,
            "inFlight": cold.in_flight,
            "heldLeases": cold.held_leases,
            "entryReady": cold_entry_ready,
            "idleTimeoutSecs": ctx.config.cold_worker_idle_secs,
            "startupTimeoutMs": ctx.config.cold_worker_startup_timeout_ms,
        },
        "agentServer": agent_server.to_json(),
        "tempFiles": {
            "count": temp_count,
            "totalBytes": temp_bytes,
        },
        "outputArtifacts": {
            "runs": artifacts.runs,
            "complete": artifacts.complete,
            "incomplete": artifacts.incomplete,
            "invalid": artifacts.invalid,
            "payloadBytes": artifacts.payload_bytes,
            "invalidPayloadBytes": artifacts.invalid_payload_bytes,
            "retentionTtlMs": artifacts.retention_ttl_ms,
            "invalidSamples": invalid_list_json,
            "invalidOmittedCount": artifacts.invalid.saturating_sub(5),
        },
    });

    ToolCallOutput::ok(lines.join("\n"), Some(structured))
}

async fn handle_envs() -> ToolCallOutput {
    let env_info = tokio::task::spawn_blocking(|| detect_environment().clone())
        .await
        .unwrap_or_else(|_| detect_environment().clone());

    let mut lines = Vec::new();

    lines.push("🐍 Python:".to_string());
    if let Some(py_path) = &env_info.python_path {
        let ver = env_info
            .python_version
            .as_deref()
            .unwrap_or("版本未知");
        lines.push(format!("  系统: {ver} | {py_path}"));
    } else {
        lines.push("  ❌ 未检测到".to_string());
    }

    if !env_info.conda_envs.is_empty() {
        lines.push(String::new());
        lines.push(format!("🐍 Conda 环境 ({}):", env_info.conda_envs.len()));
        for (name, path) in &env_info.conda_envs {
            lines.push(format!("  conda:{name} | {path}"));
        }
    }

    lines.push(String::new());
    lines.push("📦 Node.js:".to_string());
    if let Some(node_path) = &env_info.node_path {
        let ver = env_info
            .node_version
            .as_deref()
            .unwrap_or("版本未知");
        lines.push(format!("  {ver} | {node_path}"));
    } else {
        lines.push("  ❌ 未检测到".to_string());
    }

    lines.push(String::new());
    lines.push("🐚 Bash:".to_string());
    if let Some(bash_path) = &env_info.bash_path {
        lines.push(format!("  ✅ 可用 | {bash_path}"));
    } else {
        lines.push("  ❌ 未检测到（Windows 需安装 Git Bash）".to_string());
    }

    lines.push(String::new());
    lines.push("🔎 Ripgrep (rg):".to_string());
    if let Some(rg_path) = &env_info.rg_path {
        lines.push(format!("  ✅ 可用 | {rg_path}"));
    } else {
        lines.push("  ❌ 未检测到（smart_search exact 将回退内置扫描）".to_string());
    }

    lines.push(String::new());
    lines.push("🎮 GPU:".to_string());
    if let Some(gpu) = &env_info.gpu_summary {
        lines.push(format!("  ✅ {gpu}"));
    } else {
        lines.push("  ❌ 未检测到 NVIDIA GPU".to_string());
    }

    let conda_json: Vec<Value> = env_info
        .conda_envs
        .iter()
        .map(|(name, path)| json!({ "name": name, "path": path }))
        .collect();

    ToolCallOutput::ok(
        lines.join("\n"),
        Some(json!({
            "ok": true,
            "action": "envs",
            "python": {
                "available": env_info.python_path.is_some(),
                "path": env_info.python_path,
                "version": env_info.python_version,
            },
            "node": {
                "available": env_info.node_path.is_some(),
                "path": env_info.node_path,
                "version": env_info.node_version,
            },
            "bash": {
                "available": env_info.bash_path.is_some(),
                "path": env_info.bash_path,
            },
            "rg": {
                "available": env_info.rg_path.is_some(),
                "path": env_info.rg_path,
            },
            "condaEnvs": conda_json,
            "gpuSummary": env_info.gpu_summary,
        })),
    )
}

async fn handle_gpu() -> ToolCallOutput {
    let probe = tokio::task::spawn_blocking(probe_gpu_details).await;
    let Ok(Some(info)) = probe else {
        return ToolCallOutput::ok(
            "🎮 GPU/CUDA: 未检测到可用的 NVIDIA GPU（nvidia-smi 不可用或当前无 GPU 设备）",
            Some(json!({
                "ok": true,
                "action": "gpu",
                "available": false,
                "cudaVersion": Value::Null,
                "gpus": [],
            })),
        );
    };

    if info.gpus.is_empty() {
        return ToolCallOutput::ok(
            "🎮 GPU/CUDA: 未检测到可用的 NVIDIA GPU",
            Some(json!({
                "ok": true,
                "action": "gpu",
                "available": false,
                "cudaVersion": info.cuda_version,
                "gpus": [],
            })),
        );
    }

    let mut lines = vec!["🎮 GPU 详细信息".to_string(), String::new()];
    if let Some(cuda) = &info.cuda_version {
        lines.push(format!("  CUDA 版本: {cuda}"));
    }
    let mut gpus_json = Vec::with_capacity(info.gpus.len());
    for g in &info.gpus {
        if info.gpus.len() > 1 {
            lines.push(format!("  [GPU {}] {}", g.index, g.name));
        } else {
            lines.push(format!("  型号: {}", g.name));
        }
        lines.push(format!("  驱动版本: {}", g.driver_version));
        lines.push(format!("  VRAM 总量: {} MB", g.memory_total_mb));
        lines.push(format!("  VRAM 已用: {} MB", g.memory_used_mb));
        lines.push(format!("  VRAM 可用: {} MB", g.memory_free_mb));
        if let Some(util) = g.utilization_gpu_pct {
            lines.push(format!("  GPU 利用率: {util}%"));
        }
        if let Some(temp) = g.temperature_c {
            lines.push(format!("  温度: {temp}°C"));
        }
        gpus_json.push(json!({
            "index": g.index,
            "name": g.name,
            "driverVersion": g.driver_version,
            "vramTotalMB": g.memory_total_mb,
            "vramUsedMB": g.memory_used_mb,
            "vramFreeMB": g.memory_free_mb,
            "utilizationGpuPercent": g.utilization_gpu_pct,
            "temperatureC": g.temperature_c,
        }));
    }

    ToolCallOutput::ok(
        lines.join("\n"),
        Some(json!({
            "ok": true,
            "action": "gpu",
            "available": true,
            "cudaVersion": info.cuda_version,
            "gpus": gpus_json,
        })),
    )
}

async fn handle_gc(
    ctx: &Arc<AppContext>,
    args: Value,
    call_ctx: &ToolCallContext,
) -> ToolCallOutput {
    let gc_scope = match args.get("gcScope") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        Some(_) => {
            return ToolCallOutput::business_error(
                "invalid_arguments",
                "gcScope 必须是字符串（仅支持 \"council\" 或省略）",
                false,
                None,
                None,
            );
        }
    };

    if let Some(scope) = gc_scope.as_deref() {
        if scope != "council" {
            return ToolCallOutput::business_error(
                "invalid_arguments",
                format!("不支持的 gcScope: {scope}"),
                false,
                Some("省略 gcScope 清理过期临时文件与输出 artifact；传 \"council\" 执行 council 产物 GC"),
                None,
            );
        }
        if let Some(mode_val) = args.get("gcMode") {
            if !mode_val.is_null() {
                let valid = mode_val
                    .as_str()
                    .map(|m| matches!(m, "dryRun" | "apply" | "restore" | "purge"))
                    .unwrap_or(false);
                if !valid {
                    return ToolCallOutput::business_error(
                        "invalid_arguments",
                        "gcMode 仅支持 dryRun / apply / restore / purge",
                        false,
                        None,
                        None,
                    );
                }
            }
        }
        if let Some(qid_val) = args.get("quarantineId") {
            if !qid_val.is_null() {
                let valid = qid_val
                    .as_str()
                    .map(|s| !s.is_empty() && s.len() <= 160)
                    .unwrap_or(false);
                if !valid {
                    return ToolCallOutput::business_error(
                        "invalid_arguments",
                        "quarantineId 必须是 1～160 字符的字符串",
                        false,
                        None,
                        None,
                    );
                }
            }
        }
        return call_cold_bridge(ctx, "sandbox_status", args, call_ctx).await;
    }

    let cfg = ctx.config.clone();
    let res = tokio::task::spawn_blocking(move || {
        let temp = cleanup_expired_temp_files(&cfg.temp_dir, Duration::from_secs(3600));
        let artifacts = cleanup_expired_artifacts(&cfg);
        (temp, artifacts)
    })
    .await;

    let (temp, artifacts) = match res {
        Ok(v) => v,
        Err(e) => {
            return ToolCallOutput::business_error(
                "gc_failed",
                format!("执行清理失败: {e}"),
                true,
                None,
                None,
            );
        }
    };

    let active_sessions = ctx.session_manager.active_count();
    let max_sessions = ctx.session_manager.max_sessions();

    let lines = [
        "🧹 清理完成".to_string(),
        format!(
            "  临时文件: 清理 {} 个 | 保留 {} 个（{}）",
            temp.removed,
            temp.retained,
            format_bytes(temp.total_bytes)
        ),
        format!(
            "  过期输出 artifact: 清理 {} 个 | 保留 {} 个 | 无效 {} 个（缺失/损坏 manifest 目录均已保留）",
            artifacts.removed, artifacts.retained, artifacts.invalid
        ),
        format!(
            "  活跃会话: {}/{} 个（由空闲超时自动管理）",
            active_sessions, max_sessions
        ),
    ];

    ToolCallOutput::ok(
        lines.join("\n"),
        Some(json!({
            "ok": true,
            "action": "gc",
            "gcScope": "default",
            "tempFiles": {
                "removed": temp.removed,
                "retained": temp.retained,
                "totalBytes": temp.total_bytes,
            },
            "outputArtifacts": {
                "removed": artifacts.removed,
                "retained": artifacts.retained,
                "invalid": artifacts.invalid,
            },
            "activeSessions": active_sessions,
            "maxSessions": max_sessions,
        })),
    )
}

fn probe_gpu_details() -> Option<GpuProbeResult> {
    let out = run_hidden_command(
        "nvidia-smi",
        &[
            "--query-gpu=index,name,driver_version,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu",
            "--format=csv,noheader,nounits",
        ],
    )?;

    let mut gpus = Vec::new();
    for line in out.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cols: Vec<&str> = trimmed.split(',').map(|s| s.trim()).collect();
        if cols.len() < 6 {
            continue;
        }
        let index = cols[0].parse::<u32>().unwrap_or(gpus.len() as u32);
        let name = cols[1].to_string();
        let driver_version = cols[2].to_string();
        let memory_total_mb = cols[3].parse::<u64>().unwrap_or(0);
        let memory_used_mb = cols[4].parse::<u64>().unwrap_or(0);
        let memory_free_mb = cols[5]
            .parse::<u64>()
            .unwrap_or_else(|_| memory_total_mb.saturating_sub(memory_used_mb));
        let utilization_gpu_pct = cols.get(6).and_then(|s| s.parse::<u64>().ok());
        let temperature_c = cols.get(7).and_then(|s| s.parse::<u64>().ok());
        gpus.push(GpuDeviceInfo {
            index,
            name,
            driver_version,
            memory_total_mb,
            memory_used_mb,
            memory_free_mb,
            utilization_gpu_pct,
            temperature_c,
        });
    }

    if gpus.is_empty() {
        return None;
    }

    let cuda_version = run_hidden_command("nvidia-smi", &[]).and_then(|raw| {
        Regex::new(r"CUDA Version:\s*([0-9.]+)")
            .ok()
            .and_then(|re| re.captures(&raw))
            .and_then(|cap| cap.get(1))
            .map(|m| m.as_str().to_string())
    });

    Some(GpuProbeResult { cuda_version, gpus })
}

fn run_hidden_command(exe: &str, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(exe);
    cmd.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn format_mb_as_gb(mb: u64) -> String {
    format!("{:.1} GB", mb as f64 / 1024.0)
}

fn resolve_agent_home() -> PathBuf {
    if let Some(raw) = std::env::var_os("SANDBOX_AGENT_HOME") {
        if !raw.to_string_lossy().trim().is_empty() {
            return PathBuf::from(raw);
        }
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".local").join("share").join("sandbox-agent")
}

fn is_agent_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        crate::win_job::is_process_alive(pid)
    }
    #[cfg(not(windows))]
    {
        pid == std::process::id() || Path::new(&format!("/proc/{pid}")).exists()
    }
}

fn probe_agent_server_descriptor(agent_home: &Path) -> AgentServerProbe {
    let descriptor_path = agent_home.join("runtime").join("server.json");
    let meta = match std::fs::metadata(&descriptor_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return AgentServerProbe::offline();
        }
        Err(_) => {
            return AgentServerProbe::invalid("无法读取描述符元数据");
        }
    };
    if !meta.is_file() {
        return AgentServerProbe::invalid("描述符路径不是常规文件");
    }
    if meta.len() > AGENT_SERVER_DESCRIPTOR_MAX_BYTES {
        return AgentServerProbe::invalid("描述符文件超过 8192 字节限制");
    }
    let Ok(file) = std::fs::File::open(&descriptor_path) else {
        return AgentServerProbe::invalid("无法打开描述符文件");
    };
    let mut buf = Vec::with_capacity((meta.len() as usize).min(AGENT_SERVER_DESCRIPTOR_MAX_BYTES as usize));
    if file
        .take(AGENT_SERVER_DESCRIPTOR_MAX_BYTES + 1)
        .read_to_end(&mut buf)
        .is_err()
    {
        return AgentServerProbe::invalid("读取描述符文件失败");
    }
    if buf.len() as u64 > AGENT_SERVER_DESCRIPTOR_MAX_BYTES {
        return AgentServerProbe::invalid("描述符文件超过 8192 字节限制");
    }
    let Ok(val) = serde_json::from_slice::<Value>(&buf) else {
        return AgentServerProbe::invalid("描述符 JSON 解析失败");
    };
    let Some(obj) = val.as_object() else {
        return AgentServerProbe::invalid("描述符顶层不是 JSON 对象");
    };
    let Some(pid) = obj
        .get("pid")
        .and_then(Value::as_u64)
        .filter(|&p| p > 0 && p <= u32::MAX as u64)
        .map(|p| p as u32)
    else {
        return AgentServerProbe::invalid("描述符缺少有效正整数 pid");
    };
    let Some(server_instance_id) = obj
        .get("serverInstanceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    else {
        return AgentServerProbe::invalid("描述符缺少有效 serverInstanceId");
    };
    let server_instance_short_id = Some(server_instance_id.chars().take(8).collect::<String>());
    let server_version = obj
        .get("serverVersion")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let process_started_at = obj
        .get("processStartedAt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let alive = is_agent_pid_alive(pid);
    AgentServerProbe {
        state: if alive {
            "running"
        } else {
            "stale_descriptor"
        },
        descriptor_present: true,
        pid: Some(pid),
        pid_alive: Some(alive),
        server_instance_id: Some(server_instance_id),
        server_instance_short_id,
        server_version,
        process_started_at,
        detail: if alive {
            None
        } else {
            Some("描述符记录的 PID 已退出，描述符残留，下次正常连接会自动恢复".to_string())
        },
    }
}

fn format_agent_server_line(probe: &AgentServerProbe) -> String {
    match probe.state {
        "running" => {
            let pid_text = probe
                .pid
                .map(|p| p.to_string())
                .unwrap_or_else(|| "-".to_string());
            let short_id = probe.server_instance_short_id.as_deref().unwrap_or("-");
            let version = probe.server_version.as_deref().unwrap_or("-");
            let started = probe.process_started_at.as_deref().unwrap_or("-");
            format!(
                "运行中 | PID {pid_text} | 实例 {short_id} | 版本 {version} | 启动于 {started}（描述符探测，零冷桥唤醒，非实时 RPC server.info）"
            )
        }
        "stale_descriptor" => {
            let pid_text = probe
                .pid
                .map(|p| p.to_string())
                .unwrap_or_else(|| "-".to_string());
            let short_id = probe.server_instance_short_id.as_deref().unwrap_or("-");
            format!(
                "残留描述符（PID {pid_text} 已退出，实例 {short_id}；描述符探测，零冷桥唤醒，非实时 RPC server.info，下次正常连接会自动恢复）"
            )
        }
        "descriptor_invalid" => {
            let reason = probe.detail.as_deref().unwrap_or("描述符不可解析");
            format!(
                "描述符无效（{reason}；描述符探测，零冷桥唤醒，非实时 RPC server.info）"
            )
        }
        _ => "未运行（无运行描述符；描述符探测，零冷桥唤醒，非实时 RPC server.info）".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempAgentHome(PathBuf);

    impl TempAgentHome {
        fn new() -> Self {
            let dir = std::env::temp_dir()
                .join(format!("sandbox-status-agent-probe-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn write_descriptor(&self, content: &[u8]) -> PathBuf {
            let runtime = self.0.join("runtime");
            std::fs::create_dir_all(&runtime).unwrap();
            let path = runtime.join("server.json");
            std::fs::write(&path, content).unwrap();
            path
        }
    }

    impl Drop for TempAgentHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn probe_agent_server_descriptor_offline_on_empty_dir() {
        let home = TempAgentHome::new();
        let probe = probe_agent_server_descriptor(&home.0);
        assert_eq!(probe.state, "offline");
        assert!(!probe.descriptor_present);
        assert_eq!(probe.pid, None);
        assert_eq!(probe.pid_alive, None);
        assert!(!home.0.join("runtime").exists());

        let js = probe.to_json();
        assert_eq!(js["source"], json!("descriptor_probe"));
        assert_eq!(js["liveRpcVerified"], json!(false));
        assert_eq!(js["state"], json!("offline"));
        assert_eq!(js["descriptorPresent"], json!(false));
    }

    #[test]
    fn probe_agent_server_descriptor_invalid_on_corrupt_or_oversized_json() {
        let home = TempAgentHome::new();
        home.write_descriptor(b"{corrupt json");
        let corrupt = probe_agent_server_descriptor(&home.0);
        assert_eq!(corrupt.state, "descriptor_invalid");
        assert!(corrupt.descriptor_present);
        assert_eq!(corrupt.to_json()["source"], json!("descriptor_probe"));

        home.write_descriptor(br#"{"pid":0,"serverInstanceId":"110b7ef0-0325-40da-ba2b"}"#);
        let zero_pid = probe_agent_server_descriptor(&home.0);
        assert_eq!(zero_pid.state, "descriptor_invalid");
        assert!(zero_pid.descriptor_present);

        let oversized = vec![b' '; (AGENT_SERVER_DESCRIPTOR_MAX_BYTES + 16) as usize];
        home.write_descriptor(&oversized);
        let too_big = probe_agent_server_descriptor(&home.0);
        assert_eq!(too_big.state, "descriptor_invalid");
        assert!(too_big.descriptor_present);
    }

    #[test]
    fn probe_agent_server_descriptor_stale_on_dead_pid() {
        let home = TempAgentHome::new();
        let dead_pid = 999_999_997u32;
        let payload = json!({
            "schemaVersion": 1,
            "serverInstanceId": "110b7ef0-0325-40da-ba2b-fb6a371f66a6",
            "pid": dead_pid,
            "processStartedAt": "2026-12-15T20:21:14.532Z",
            "serverVersion": "1.21.1"
        });
        let path = home.write_descriptor(serde_json::to_string(&payload).unwrap().as_bytes());
        let probe = probe_agent_server_descriptor(&home.0);
        assert_eq!(probe.state, "stale_descriptor");
        assert!(probe.descriptor_present);
        assert_eq!(probe.pid, Some(dead_pid));
        assert_eq!(probe.pid_alive, Some(false));
        assert_eq!(
            probe.server_instance_id.as_deref(),
            Some("110b7ef0-0325-40da-ba2b-fb6a371f66a6")
        );
        assert_eq!(probe.server_instance_short_id.as_deref(), Some("110b7ef0"));
        assert_eq!(probe.server_version.as_deref(), Some("1.21.1"));
        assert_eq!(
            probe.process_started_at.as_deref(),
            Some("2026-12-15T20:21:14.532Z")
        );
        assert!(path.is_file());

        let line = format_agent_server_line(&probe);
        assert!(line.contains("已退出"));
        assert!(line.contains("描述符探测"));
        assert!(line.contains("自动恢复"));
    }

    #[test]
    fn probe_agent_server_descriptor_running_on_current_pid() {
        let home = TempAgentHome::new();
        let current_pid = std::process::id();
        let payload = json!({
            "schemaVersion": 1,
            "serverInstanceId": "abcdef12-3456-7890-abcd-ef1234567890",
            "pid": current_pid,
            "processStartedAt": "2026-12-15T20:30:00.000Z",
            "serverVersion": "1.21.1",
            "credentialRef": "C:\\secret\\control.key"
        });
        home.write_descriptor(serde_json::to_string(&payload).unwrap().as_bytes());
        let probe = probe_agent_server_descriptor(&home.0);
        assert_eq!(probe.state, "running");
        assert!(probe.descriptor_present);
        assert_eq!(probe.pid, Some(current_pid));
        assert_eq!(probe.pid_alive, Some(true));
        assert_eq!(probe.server_instance_short_id.as_deref(), Some("abcdef12"));
        assert_eq!(probe.server_version.as_deref(), Some("1.21.1"));
        assert_eq!(
            probe.process_started_at.as_deref(),
            Some("2026-12-15T20:30:00.000Z")
        );

        let js = probe.to_json();
        assert_eq!(js["source"], json!("descriptor_probe"));
        assert_eq!(js["liveRpcVerified"], json!(false));
        assert_eq!(js["state"], json!("running"));
        assert!(js.get("credentialRef").is_none());

        let line = format_agent_server_line(&probe);
        assert!(line.contains("运行中"));
        assert!(line.contains("描述符探测"));
        assert!(line.contains("非实时 RPC server.info"));
    }
}
