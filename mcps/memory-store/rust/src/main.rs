mod codex_list_ro;
mod node_worker;
mod protocol;
mod query_ro;
mod stamp;
mod startup_scan;
mod store_ro;

use std::env;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

use crate::codex_list_ro::CodexReadOnlyCache;
use crate::node_worker::{NodeWorkerConfig, NodeWorkerSupervisor};
use crate::protocol::{ConcurrencyGate, McpApp, McpContract};
use crate::startup_scan::scan_startup_recovery_needs;
use crate::store_ro::ReadOnlyStore;

fn resolve_data_root() -> PathBuf {
    if let Ok(explicit) = env::var("MEMORY_STORE_DATA_ROOT") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let home = env::var("USERPROFILE")
        .or_else(|_| env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join(".gemini")
        .join("antigravity")
        .join("memory-store")
}

fn resolve_default_node_entry() -> PathBuf {
    if let Ok(exe) = env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            let candidates = [
                exe_dir.join("dist").join("index.js"),
                exe_dir.join("index.js"),
                exe_dir
                    .join("..")
                    .join("..")
                    .join("..")
                    .join("dist")
                    .join("index.js"),
                exe_dir.join("..").join("..").join("dist").join("index.js"),
            ];
            for cand in candidates {
                if cand.is_file() {
                    return cand;
                }
            }
        }
    }
    PathBuf::from("dist").join("index.js")
}

#[cfg(windows)]
fn get_parent_pid() -> Option<u32> {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    let current_pid = std::process::id();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return None;
        }
        let mut entry: PROCESSENTRY32W = zeroed();
        entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut parent = None;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                if entry.th32ProcessID == current_pid {
                    parent = Some(entry.th32ParentProcessID);
                    break;
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
        parent.filter(|&p| p > 0)
    }
}

#[cfg(not(windows))]
fn get_parent_pid() -> Option<u32> {
    None
}

#[cfg(windows)]
fn is_pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE as u32
    }
}

#[cfg(not(windows))]
fn is_pid_alive(_pid: u32) -> bool {
    true
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    let data_root = resolve_data_root();
    let default_node_entry = resolve_default_node_entry();
    let worker_config = NodeWorkerConfig::from_env(data_root.clone(), default_node_entry);

    let contract = match McpContract::load(&worker_config.node_entry) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[memory-store-rust] fatal: failed to load MCP contract snapshot: {e}");
            std::process::exit(1);
        }
    };

    eprintln!(
        "[memory-store-rust] v{} (contract v{}) starting; data_root={}, contract_dir={}, node_entry={}, idle_ttl_ms={}",
        env!("CARGO_PKG_VERSION"),
        contract.version,
        data_root.display(),
        contract.contract_dir.display(),
        worker_config.node_entry.display(),
        worker_config.idle_ttl_ms,
    );

    let store = Arc::new(ReadOnlyStore::new(data_root.clone()));
    let codex_cache = Arc::new(CodexReadOnlyCache::new());
    let worker = NodeWorkerSupervisor::new(worker_config);
    let app = Arc::new(McpApp {
        contract,
        store,
        codex_cache,
        worker: worker.clone(),
        gate: ConcurrencyGate::from_env(),
    });

    // 1. 冷启 0-Node 只读速扫（不阻塞 initialize 握手；扫完并完成必要拉起后才置 startup_scan_done）
    let scan_root = data_root.clone();
    let scan_worker = worker.clone();
    tokio::spawn(async move {
        let report = tokio::task::spawn_blocking(move || scan_startup_recovery_needs(&scan_root))
            .await
            .unwrap_or(startup_scan::StartupScanReport {
                needs_node_worker: false,
                reasons: Vec::new(),
            });
        if report.needs_node_worker {
            eprintln!(
                "[memory-store-rust] startup scan detected pending recovery ({:?}); starting managed Node worker",
                report.reasons
            );
            if let Err(e) = scan_worker.ensure_started_for_recovery().await {
                eprintln!("[memory-store-rust] startup recovery Node launch failed: {e:?}");
            }
        } else {
            eprintln!("[memory-store-rust] startup scan clean; staying in 0-Node resident mode");
        }
        scan_worker.mark_startup_scan_done();
    });

    // 2. 空闲排空看门狗（每 5s 检查一次，仅对按需 Node Worker 做安全排空；Rust 常驻进程永不空闲自杀）
    let idle_worker = worker.clone();
    let check_interval_ms = (idle_worker.idle_ttl_ms() / 4).clamp(500, 5_000);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(check_interval_ms));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            if idle_worker.is_worker_running().await {
                idle_worker.maybe_drain_idle().await;
            }
        }
    });

    // 3. 父进程存活守护（Windows 原生，连续 3 次不可达后优雅排空 Node 并退出，无孤儿残留）
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::watch::channel(false);
    if env::var("MEMORY_STORE_DISABLE_PARENT_WATCH").ok().as_deref() != Some("1") {
        if let Some(ppid) = get_parent_pid() {
            let parent_shutdown = shutdown_tx.clone();
            tokio::spawn(async move {
                let mut failures = 0u32;
                loop {
                    let wait = if failures == 0 {
                        Duration::from_secs(30)
                    } else {
                        Duration::from_secs(5)
                    };
                    tokio::time::sleep(wait).await;
                    if is_pid_alive(ppid) {
                        failures = 0;
                    } else {
                        failures += 1;
                        if failures >= 3 {
                            eprintln!(
                                "[memory-store-rust] parent PID {ppid} confirmed dead (3 consecutive checks); shutting down"
                            );
                            let _ = parent_shutdown.send(true);
                            break;
                        }
                    }
                }
            });
        }
    }

    // 4. 专用 stdout 串行写协程（保证每条 JSON-RPC 响应完整单行输出，不交错）
    let (stdout_tx, mut stdout_rx) = mpsc::unbounded_channel::<String>();
    let writer_handle = tokio::spawn(async move {
        let mut out = tokio::io::stdout();
        while let Some(line) = stdout_rx.recv().await {
            if out.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if out.write_all(b"\n").await.is_err() {
                break;
            }
            if out.flush().await.is_err() {
                break;
            }
        }
    });

    // 5. stdin 主读循环（并发派发每个 JSON-RPC 请求，不因慢请求阻塞其他调用）
    let mut stdin_lines = BufReader::new(tokio::io::stdin()).lines();
    let shutdown_reason;
    loop {
        tokio::select! {
            biased;
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    shutdown_reason = "parent_dead";
                    break;
                }
            }
            _ = tokio::signal::ctrl_c() => {
                eprintln!("[memory-store-rust] received Ctrl-C/SIGINT; shutting down");
                shutdown_reason = "sigint";
                break;
            }
            line_res = stdin_lines.next_line() => {
                match line_res {
                    Ok(Some(line)) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        let parsed: Value = match serde_json::from_str(trimmed) {
                            Ok(v) => v,
                            Err(e) => {
                                eprintln!("[memory-store-rust] invalid JSON on stdin: {e}");
                                continue;
                            }
                        };
                        let app_ref = app.clone();
                        let tx_ref = stdout_tx.clone();
                        tokio::spawn(async move {
                            if let Some(resp) = app_ref.handle_rpc_message(parsed).await {
                                if let Ok(encoded) = serde_json::to_string(&resp) {
                                    let _ = tx_ref.send(encoded);
                                }
                            }
                        });
                    }
                    Ok(None) => {
                        eprintln!("[memory-store-rust] stdin EOF; shutting down");
                        shutdown_reason = "stdin_eof";
                        break;
                    }
                    Err(e) => {
                        eprintln!("[memory-store-rust] stdin read error: {e}; shutting down");
                        shutdown_reason = "stdin_error";
                        break;
                    }
                }
            }
        }
    }

    worker.shutdown_gracefully(shutdown_reason).await;
    drop(stdout_tx);
    let _ = tokio::time::timeout(Duration::from_secs(2), writer_handle).await;
    eprintln!("[memory-store-rust] exited cleanly");
}
