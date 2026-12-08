//! 启动单写入方扫尾：
//! 由 Rust 主进程在启动时独立执行（零 Node 唤醒），与冷桥 `SANDBOX_COLD_WORKER_MODE=1` 互不重复写入：
//! 1. 扫描 `bg-tasks/*.json`：将上次进程崩溃残留的 `running` 任务标记为 `interrupted`；
//! 2. 扫描 `council-tasks/*/{spec,progress,done}.json`：标记崩溃未终态任务，清理超过 15 天的终态目录（保留含 `.preserve` 标记项）；
//! 3. 统计当前 `bg-tasks` 与 `temp` 文件供 `sandbox_status overview` 直读（不唤醒冷桥）。

use serde_json::Value;
use std::path::Path;
use std::time::{Duration, SystemTime};

use crate::config::SandboxConfig;
use crate::win_job::is_process_alive;

#[derive(Debug, Clone, Default)]
pub struct BgTaskSummary {
    pub running: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Default)]
pub struct TempCleanupStats {
    pub removed: usize,
    pub retained: usize,
    pub total_bytes: u64,
}

pub fn run_startup_maintenance(cfg: &SandboxConfig) {
    cfg.ensure_dirs();
    let _ = recover_stale_bg_tasks(&cfg.bg_tasks_dir);
    let _ = recover_stale_council_tasks(&cfg.council_tasks_dir);
    let _ = cleanup_expired_temp_files(&cfg.temp_dir, Duration::from_secs(3600));
}

pub fn recover_stale_bg_tasks(bg_dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(bg_dir) else {
        return 0;
    };
    let mut marked = 0usize;
    let now_iso = chrono::Utc::now().to_rfc3339();
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&p) else {
            continue;
        };
        let Ok(mut val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let status = val.get("status").and_then(|v| v.as_str()).unwrap_or("");
        if status == "running" || status == "queued" || status == "pending" {
            // 如果登记了存活 workerPid 且仍存活则不覆盖
            let alive = val
                .get("workerPid")
                .and_then(|v| v.as_u64())
                .map(|pid| is_process_alive(pid as u32))
                .unwrap_or(false);
            if !alive {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("status".to_string(), Value::String("interrupted".to_string()));
                    obj.insert(
                        "error".to_string(),
                        Value::String("进程重启或异常退出，任务已中断".to_string()),
                    );
                    obj.insert("completedAt".to_string(), Value::String(now_iso.clone()));
                    if let Ok(updated) = serde_json::to_string_pretty(&val) {
                        let tmp = p.with_extension("json.tmp");
                        if std::fs::write(&tmp, updated).is_ok() {
                            let _ = std::fs::rename(&tmp, &p);
                            marked += 1;
                        }
                    }
                }
            }
        }
    }
    marked
}

pub fn recover_stale_council_tasks(council_dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(council_dir) else {
        return 0;
    };
    let mut touched = 0usize;
    let fifteen_days = Duration::from_secs(15 * 24 * 3600);
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        if dir.join(".preserve").exists() {
            continue;
        }
        let done_path = dir.join("done.json");
        if done_path.is_file() {
            if let Ok(meta) = std::fs::metadata(&done_path) {
                if let Ok(modified) = meta.modified() {
                    if now.duration_since(modified).unwrap_or_default() > fifteen_days {
                        let _ = std::fs::remove_dir_all(&dir);
                        touched += 1;
                    }
                }
            }
            continue;
        }
        // 未完成任务检查 workerPid 是否已退出
        let progress_path = dir.join("progress.json");
        if let Ok(raw) = std::fs::read_to_string(&progress_path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                let alive = val
                    .get("workerPid")
                    .or_else(|| val.get("pid"))
                    .and_then(|v| v.as_u64())
                    .map(|pid| is_process_alive(pid as u32))
                    .unwrap_or(false);
                if !alive {
                    let spec_val = std::fs::read_to_string(dir.join("spec.json"))
                        .ok()
                        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
                    let task_id = val
                        .get("taskId")
                        .or_else(|| spec_val.as_ref().and_then(|s| s.get("taskId")))
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| {
                            dir.file_name()
                                .map(|n| n.to_string_lossy().to_string())
                                .unwrap_or_default()
                        });
                    let run_id = val
                        .get("runId")
                        .or_else(|| spec_val.as_ref().and_then(|s| s.get("runId")))
                        .cloned()
                        .unwrap_or(Value::Null);
                    let owner_id = val
                        .get("ownerId")
                        .or_else(|| spec_val.as_ref().and_then(|s| s.get("ownerId")))
                        .and_then(|v| v.as_str())
                        .unwrap_or("global");
                    let artifact_manifest_path = val
                        .get("artifactManifestPath")
                        .or_else(|| {
                            spec_val
                                .as_ref()
                                .and_then(|s| s.get("artifactManifestPath"))
                        })
                        .cloned()
                        .unwrap_or(Value::Null);
                    let interrupted = serde_json::json!({
                        "taskId": task_id,
                        "runId": run_id,
                        "ownerId": owner_id,
                        "artifactManifestPath": artifact_manifest_path,
                        "status": "interrupted",
                        "error": "backend restarted while council worker was not alive",
                        "completedAt": chrono::Utc::now().to_rfc3339(),
                    });
                    if let Ok(s) = serde_json::to_string_pretty(&interrupted) {
                        let tmp = dir.join("done.json.tmp");
                        if std::fs::write(&tmp, s).is_ok() {
                            if std::fs::rename(&tmp, &done_path).is_ok() {
                                touched += 1;
                            } else {
                                let _ = std::fs::remove_file(&tmp);
                            }
                        }
                    }
                }
            }
        }
    }
    touched
}

pub fn scan_bg_task_summary(bg_dir: &Path) -> BgTaskSummary {
    let mut summary = BgTaskSummary::default();
    let Ok(entries) = std::fs::read_dir(bg_dir) else {
        return summary;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        summary.total += 1;
        if let Ok(raw) = std::fs::read_to_string(&p) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                let st = val.get("status").and_then(|v| v.as_str()).unwrap_or("");
                if st == "running" || st == "queued" || st == "pending" {
                    summary.running += 1;
                }
            }
        }
    }
    summary
}

pub fn cleanup_expired_temp_files(temp_dir: &Path, max_age: Duration) -> TempCleanupStats {
    let mut stats = TempCleanupStats::default();
    let Ok(entries) = std::fs::read_dir(temp_dir) else {
        return stats;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let p = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let expired = meta
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .map(|age| age > max_age)
            .unwrap_or(false);
        if expired {
            if std::fs::remove_file(&p).is_ok() {
                stats.removed += 1;
                continue;
            }
        }
        stats.retained += 1;
        stats.total_bytes = stats.total_bytes.saturating_add(meta.len());
    }
    stats
}

pub fn stat_temp_files(temp_dir: &Path) -> (usize, u64) {
    let mut count = 0usize;
    let mut bytes = 0u64;
    if let Ok(entries) = std::fs::read_dir(temp_dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    count += 1;
                    bytes = bytes.saturating_add(meta.len());
                }
            }
        }
    }
    (count, bytes)
}
