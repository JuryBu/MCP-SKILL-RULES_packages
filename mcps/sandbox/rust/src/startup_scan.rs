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

fn is_reparse_or_symlink(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    false
}

fn is_whitelisted_media_file(name: &std::ffi::OsStr) -> bool {
    name.to_str().is_some_and(|s| {
        matches!(s, "blocks.jsonl" | "sandbox.py" | "sandbox.cjs" | ".capture.lock")
            || crate::media::is_render_temp_name(s)
    })
}

fn inspect_media_temp_dir(
    dir: &Path,
    dir_meta: &std::fs::Metadata,
) -> Option<(bool, SystemTime, u64, Vec<std::path::PathBuf>)> {
    let entries = std::fs::read_dir(dir).ok()?;
    let mut latest_mtime = dir_meta.modified().ok()?;
    let mut total_bytes = 0u64;
    let mut files = Vec::new();
    let mut all_whitelisted = true;

    for entry_res in entries {
        let Ok(entry) = entry_res else {
            all_whitelisted = false;
            continue;
        };
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            all_whitelisted = false;
            continue;
        };
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            all_whitelisted = false;
            continue;
        }
        if let Ok(mtime) = meta.modified() {
            if mtime > latest_mtime {
                latest_mtime = mtime;
            }
        }
        total_bytes = total_bytes.saturating_add(meta.len());
        if is_whitelisted_media_file(&entry.file_name()) {
            files.push(path);
        } else {
            all_whitelisted = false;
        }
    }
    Some((all_whitelisted, latest_mtime, total_bytes, files))
}

/// 跨进程占有探测：仅在确认过期后调用，探测 `blocks.jsonl`/`.capture.lock` 是否仍被其他 MCP 实例持有。
fn is_media_blocks_in_use(dir: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let blocks = dir.join("blocks.jsonl");
        let Ok(meta) = std::fs::symlink_metadata(&blocks) else {
            return false;
        };
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            return true;
        }
        // 若其他进程仍持有 blocks.jsonl 句柄（share_mode=3），share_mode=0 独占打开将失败
        let mut opts = std::fs::OpenOptions::new();
        opts.read(true).write(true).share_mode(0);
        if opts.open(&blocks).is_err() {
            return true;
        }
        return false;
    }
    #[cfg(not(windows))]
    {
        let lock = dir.join(".capture.lock");
        if let Ok(meta) = std::fs::symlink_metadata(&lock) {
            if is_reparse_or_symlink(&meta) || !meta.is_file() {
                return true;
            }
            let Ok(file) = std::fs::OpenOptions::new().read(true).write(true).open(&lock) else {
                return true;
            };
            if file.try_lock().is_err() {
                return true;
            }
        }
        false
    }
}

pub fn cleanup_expired_temp_files(temp_dir: &Path, max_age: Duration) -> TempCleanupStats {
    let mut stats = TempCleanupStats::default();
    let Ok(entries) = std::fs::read_dir(temp_dir) else {
        return stats;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let p = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&p) else {
            continue;
        };
        if is_reparse_or_symlink(&meta) {
            continue;
        }
        if meta.is_file() {
            let expired = meta
                .modified()
                .ok()
                .and_then(|m| now.duration_since(m).ok())
                .map(|age| age > max_age)
                .unwrap_or(false);
            if expired && std::fs::remove_file(&p).is_ok() {
                stats.removed += 1;
                continue;
            }
            stats.retained += 1;
            stats.total_bytes = stats.total_bytes.saturating_add(meta.len());
            continue;
        }
        if meta.is_dir()
            && entry
                .file_name()
                .to_str()
                .is_some_and(|n| n.starts_with("media-"))
        {
            if let Some((all_whitelisted, latest_mtime, dir_bytes, mut files)) =
                inspect_media_temp_dir(&p, &meta)
            {
                let expired = now
                    .duration_since(latest_mtime)
                    .ok()
                    .map(|age| age > max_age)
                    .unwrap_or(false);
                // 仅当全部为白名单且已过期时再短路核查进程内/跨进程占有，绝不触碰未过期活跃目录
                if all_whitelisted
                    && expired
                    && !crate::media::is_active_media_dir(&p)
                    && !is_media_blocks_in_use(&p)
                {
                    // 优先删除 blocks.jsonl，若删不掉立刻中止，避免误删运行中任务的 sandbox.py/sandbox.cjs
                    files.sort_by_key(|f| {
                        if f.file_name().and_then(|n| n.to_str()) == Some("blocks.jsonl") {
                            0u8
                        } else {
                            1u8
                        }
                    });
                    let mut all_deleted = true;
                    for f in &files {
                        if std::fs::remove_file(f).is_err() {
                            all_deleted = false;
                            break;
                        }
                    }
                    if all_deleted && std::fs::remove_dir(&p).is_ok() {
                        stats.removed += 1;
                        continue;
                    }
                    // 部分失败时重新统计真实剩余字节，确保与 overview 口径一致
                    let remaining_bytes = inspect_media_temp_dir(&p, &meta)
                        .map(|(_, _, b, _)| b)
                        .unwrap_or(0);
                    stats.retained += 1;
                    stats.total_bytes = stats.total_bytes.saturating_add(remaining_bytes);
                    continue;
                }
                stats.retained += 1;
                stats.total_bytes = stats.total_bytes.saturating_add(dir_bytes);
            }
        }
    }
    stats
}

pub fn stat_temp_files(temp_dir: &Path) -> (usize, u64) {
    let mut count = 0usize;
    let mut bytes = 0u64;
    if let Ok(entries) = std::fs::read_dir(temp_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if let Ok(meta) = std::fs::symlink_metadata(&p) {
                if is_reparse_or_symlink(&meta) {
                    continue;
                }
                if meta.is_file() {
                    count += 1;
                    bytes = bytes.saturating_add(meta.len());
                } else if meta.is_dir()
                    && entry
                        .file_name()
                        .to_str()
                        .is_some_and(|n| n.starts_with("media-"))
                {
                    if let Some((_, _, dir_bytes, _)) = inspect_media_temp_dir(&p, &meta) {
                        count += 1;
                        bytes = bytes.saturating_add(dir_bytes);
                    }
                }
            }
        }
    }
    (count, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_removes_expired_whitelisted_media_dirs_and_preserves_unknown() {
        let base = std::env::temp_dir().join(format!(
            "sandbox-startup-scan-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&base).unwrap();

        let expired_media = base.join("media-expired-1");
        std::fs::create_dir_all(&expired_media).unwrap();
        std::fs::write(expired_media.join("blocks.jsonl"), b"").unwrap();
        std::fs::write(expired_media.join("sandbox.py"), b"# helper").unwrap();
        std::fs::write(expired_media.join("sandbox.cjs"), b"// helper").unwrap();
        std::fs::write(
            expired_media.join("render-01234567-89ab-4cde-8f01-23456789abcd.tmp"),
            b"mp3tmp",
        )
        .unwrap();

        let unknown_media = base.join("media-unknown-2");
        std::fs::create_dir_all(&unknown_media).unwrap();
        std::fs::write(unknown_media.join("blocks.jsonl"), b"").unwrap();
        std::fs::write(unknown_media.join("user-note.txt"), b"keep").unwrap();

        let other_dir = base.join("other-dir");
        std::fs::create_dir_all(&other_dir).unwrap();
        std::fs::write(other_dir.join("data.txt"), b"keep").unwrap();

        // 稍作等待确保 0 秒阈值触发过期清理
        std::thread::sleep(Duration::from_millis(20));
        let stats = cleanup_expired_temp_files(&base, Duration::from_millis(1));
        assert_eq!(stats.removed, 1);
        assert!(!expired_media.exists());
        assert!(unknown_media.exists());
        assert!(other_dir.exists());

        // 未过期目录必须保留
        let fresh_media = base.join("media-fresh-3");
        std::fs::create_dir_all(&fresh_media).unwrap();
        std::fs::write(fresh_media.join("blocks.jsonl"), b"123").unwrap();
        let stats_fresh = cleanup_expired_temp_files(&base, Duration::from_secs(3600));
        assert_eq!(stats_fresh.removed, 0);
        assert!(fresh_media.exists());

        let (count, _) = stat_temp_files(&base);
        assert_eq!(count, 2); // unknown_media + fresh_media

        // 活跃被占用 blocks.jsonl 的过期目录（模拟超 1h 长任务）：绝不删 sandbox.py / sandbox.cjs
        let active_media = base.join("media-active-locked-4");
        std::fs::create_dir_all(&active_media).unwrap();
        let blocks_path = active_media.join("blocks.jsonl");
        let mut opts = std::fs::OpenOptions::new();
        opts.read(true).write(true).create(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            opts.share_mode(3);
        }
        let _held = opts.open(&blocks_path).unwrap();
        #[cfg(not(windows))]
        let _held_lock = {
            let f = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .open(active_media.join(".capture.lock"))
                .unwrap();
            f.lock_shared().unwrap();
            f
        };
        std::fs::write(active_media.join("sandbox.py"), b"# active py").unwrap();
        std::fs::write(active_media.join("sandbox.cjs"), b"// active cjs").unwrap();
        std::thread::sleep(Duration::from_millis(20));
        let stats_active = cleanup_expired_temp_files(&base, Duration::from_millis(1));
        // fresh_media 已过期且未被占用应被清理(1)，active_media 虽过期但 blocks.jsonl 被持有绝不可被删
        assert_eq!(stats_active.removed, 1);
        assert!(!fresh_media.exists());
        assert!(active_media.join("sandbox.py").is_file());
        assert!(active_media.join("sandbox.cjs").is_file());
        let (ov_count, ov_bytes) = stat_temp_files(&base);
        assert_eq!(ov_count, stats_active.retained);
        assert_eq!(ov_bytes, stats_active.total_bytes);
        #[cfg(not(windows))]
        drop(_held_lock);
        drop(_held);

        let _ = std::fs::remove_dir_all(&base);
    }
}
