//! MCP 进程生命周期管理：
//! - 绑定父进程 ppid（Antigravity LS / Broker），单次探测失败切 5s 快速复核，连续 3 次死亡才优雅退出；
//! - stdin EOF 快速触发优雅关机回调（防 broker 30s reload 超时）；
//! - 非 LS 且非 Broker 包装环境启用 1 小时空闲兜底退出。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::win_job::{get_parent_pid, get_process_image_name, is_process_alive, now_epoch_ms};

pub struct LifecycleGuard {
    pub parent_pid: Option<u32>,
    pub is_antigravity_ls: bool,
    pub is_broker_wrapped: bool,
    last_activity_ms: AtomicU64,
    shutdown_flag: Arc<AtomicBool>,
}

impl LifecycleGuard {
    pub fn new(shutdown_flag: Arc<AtomicBool>) -> Arc<Self> {
        let parent_pid = get_parent_pid();
        let is_antigravity_ls = parent_pid
            .and_then(get_process_image_name)
            .map(|name| name.starts_with("language_server"))
            .unwrap_or(false);
        let is_broker_wrapped = std::env::var("CODEX_MCP_WRAPPER")
            .map(|v| v.trim() == "1")
            .unwrap_or(false);
        Arc::new(Self {
            parent_pid,
            is_antigravity_ls,
            is_broker_wrapped,
            last_activity_ms: AtomicU64::new(now_epoch_ms()),
            shutdown_flag,
        })
    }

    pub fn touch(&self) {
        self.last_activity_ms
            .store(now_epoch_ms(), Ordering::Relaxed);
    }

    pub fn spawn_monitor(self: &Arc<Self>, shutdown_notify: Arc<tokio::sync::Notify>) {
        let this = Arc::clone(self);
        tokio::spawn(async move {
            let mut consecutive_dead = 0u32;
            loop {
                let interval = if consecutive_dead > 0 {
                    Duration::from_secs(5)
                } else {
                    Duration::from_secs(30)
                };
                tokio::time::sleep(interval).await;
                if this.shutdown_flag.load(Ordering::Relaxed) {
                    break;
                }
                if let Some(ppid) = this.parent_pid {
                    if is_process_alive(ppid) {
                        consecutive_dead = 0;
                    } else {
                        consecutive_dead += 1;
                        if consecutive_dead >= 3 {
                            eprintln!(
                                "[sandbox-mcp] parent pid {ppid} confirmed dead after 3 checks, shutting down"
                            );
                            this.shutdown_flag.store(true, Ordering::SeqCst);
                            shutdown_notify.notify_waiters();
                            break;
                        }
                    }
                }
                // 非 LS 且非 Broker 包装环境：1 小时空闲退出兜底
                if !this.is_antigravity_ls && !this.is_broker_wrapped {
                    let idle_ms = now_epoch_ms()
                        .saturating_sub(this.last_activity_ms.load(Ordering::Relaxed));
                    if idle_ms >= 3_600_000 {
                        eprintln!("[sandbox-mcp] idle timeout (1h) reached, shutting down");
                        this.shutdown_flag.store(true, Ordering::SeqCst);
                        shutdown_notify.notify_waiters();
                        break;
                    }
                }
            }
        });
    }
}
