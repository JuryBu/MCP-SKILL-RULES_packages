mod admission;
mod app;
mod cold_bridge;
mod config;
mod env;
mod lifecycle;
mod mcp;
mod media;
mod output;
mod startup_scan;
mod tools;
mod win_job;

use parking_lot::Mutex as SyncMutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, Mutex};

const MAX_STDIN_LINE_BYTES: usize = 64 * 1024 * 1024;

use crate::app::AppContext;
use crate::config::{SandboxConfig, SERVER_NAME, SERVER_VERSION};
use crate::lifecycle::LifecycleGuard;
use crate::mcp::{
    err_response, handle_initialize, handle_resources_list, handle_resources_read,
    handle_tools_list, ok_response, JsonRpcRequest,
};

fn main() {
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(first) = raw_args.first().map(|s| s.as_str()) {
        match first {
            "--emit-media" => std::process::exit(media::run(&raw_args[1..])),
            "--job-runner" => {
                let code = win_job::run_job_runner_cli(&raw_args[1..]);
                std::process::exit(code);
            }
            "--monitor-system" => {
                let code = win_job::run_monitor_system_cli(&raw_args[1..]);
                std::process::exit(code);
            }
            "--launch-bootstrap" => {
                let code = tools::launch::run_launch_bootstrap_cli(&raw_args[1..]);
                std::process::exit(code);
            }
            "--launch-worker" => {
                let code = tools::launch::run_launch_worker_cli(&raw_args[1..]);
                std::process::exit(code);
            }
            "--version" | "-V" => {
                println!("{SERVER_NAME} {SERVER_VERSION}");
                std::process::exit(0);
            }
            _ => {}
        }
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .expect("build tokio runtime");
    rt.block_on(run_mcp_server());
}

fn request_id_key(id: &Value) -> String {
    match id {
        Value::String(s) => format!("s:{s}"),
        Value::Number(n) => format!("n:{n}"),
        other => other.to_string(),
    }
}

async fn run_mcp_server() {
    // 清除 MCP 主进程自身 stdin/stdout/stderr 的可继承标志，防止脱离后代进程意外攥住通信管道阻塞 EOF
    win_job::disable_stdio_handle_inheritance();
    // 初始化外层防孤儿 Win32 Job Object（仅设 KILL_ON_JOB_CLOSE，无内存限额；launch 脱离长任务绝不加入）
    win_job::init_parent_job();

    let config = SandboxConfig::from_env();
    // 启动单写入方扫尾（bg-tasks / temp/council-tasks 崩溃标记 + 过期 temp 清理；零 Node 唤醒）
    startup_scan::run_startup_maintenance(&config);

    let ctx = AppContext::new(config.clone());

    // 启动进程内 Win32 系统内存水位监控线程（替代 16MB C# --monitor-system 子进程）
    if let Ok(first_sample) = win_job::query_system_memory_once() {
        ctx.admission.update_system_sample(first_sample);
    }
    let admission_for_mon = Arc::clone(&ctx.admission);
    let monitor_stop = Arc::clone(&ctx.shutdown_flag);
    let _monitor_thread = win_job::start_in_process_monitor(500, monitor_stop, move |sample| {
        admission_for_mon.update_system_sample(sample);
    });

    // 启动 launch 后台恢复扫描与 15s 增量维护
    ctx.launch_manager.start_background_reaper();

    // 每 30 分钟定期清理过期 temp 与 output-artifacts（放入 blocking 线程池，绝不删缺 manifest 的历史目录）
    let cfg_for_gc = config.clone();
    let stop_for_gc = Arc::clone(&ctx.shutdown_flag);
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(1800));
        ticker.tick().await;
        while !stop_for_gc.load(Ordering::Relaxed) {
            ticker.tick().await;
            if stop_for_gc.load(Ordering::Relaxed) {
                break;
            }
            let cfg_snap = cfg_for_gc.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = startup_scan::cleanup_expired_temp_files(
                    &cfg_snap.temp_dir,
                    std::time::Duration::from_secs(3600),
                );
                let _ = output::cleanup_expired_artifacts(&cfg_snap);
            })
            .await;
        }
    });

    // ppid 容错心跳与空闲监控
    let lifecycle = LifecycleGuard::new(Arc::clone(&ctx.shutdown_flag));
    lifecycle.spawn_monitor(Arc::clone(&ctx.shutdown_notify));

    let stdin = tokio::io::stdin();
    let mut reader = BufReader::new(stdin);
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let stdout = Arc::new(Mutex::new(tokio::io::stdout()));
    let in_flight: Arc<SyncMutex<HashMap<String, Arc<AtomicBool>>>> =
        Arc::new(SyncMutex::new(HashMap::new()));

    loop {
        line_buf.clear();
        let read_res = {
            let mut limited = (&mut reader).take(MAX_STDIN_LINE_BYTES as u64 + 1);
            tokio::select! {
                _ = ctx.shutdown_notify.notified() => break,
                res = limited.read_until(b'\n', &mut line_buf) => res,
            }
        };
        match read_res {
            Ok(0) => break, // stdin EOF：快速触发优雅关机
            Ok(n) if n > MAX_STDIN_LINE_BYTES => {
                // 吞掉超长行剩余字节并返 -32700，防止单行 OOM
                let resp = err_response(
                    Value::Null,
                    -32700,
                    format!("Parse error: JSON-RPC frame exceeds {MAX_STDIN_LINE_BYTES} bytes limit"),
                );
                if !write_raw_json_line(&stdout, &serde_json::to_value(resp).unwrap_or(Value::Null)).await {
                    break;
                }
                break;
            }
            Ok(_) => {}
            Err(_) => break,
        }

        let line = String::from_utf8_lossy(&line_buf);
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        lifecycle.touch();

        let req: JsonRpcRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let resp = err_response(Value::Null, -32700, format!("Parse error: {e}"));
                if !write_raw_json_line(&stdout, &serde_json::to_value(resp).unwrap_or(Value::Null)).await {
                    ctx.shutdown_notify.notify_waiters();
                    break;
                }
                continue;
            }
        };
        let request_received_at = std::time::Instant::now();
        let request_received_at_ms = win_job::now_epoch_ms();

        // 处理客户端通知（含 notifications/cancelled）
        let Some(req_id) = req.id.clone() else {
            if req.method == "notifications/cancelled" {
                if let Some(target_id) = req.params.get("requestId") {
                    let key = request_id_key(target_id);
                    if let Some(flag) = in_flight.lock().get(&key) {
                        flag.store(true, Ordering::SeqCst);
                    }
                }
            }
            continue;
        };

        let id_key = request_id_key(&req_id);
        let cancel_flag = Arc::new(AtomicBool::new(false));
        in_flight
            .lock()
            .insert(id_key.clone(), Arc::clone(&cancel_flag));

        let ctx_c = Arc::clone(&ctx);
        let stdout_c = Arc::clone(&stdout);
        let in_flight_c = Arc::clone(&in_flight);
        tokio::spawn(async move {
            struct InFlightGuard {
                map: Arc<SyncMutex<HashMap<String, Arc<AtomicBool>>>>,
                key: String,
            }
            impl Drop for InFlightGuard {
                fn drop(&mut self) {
                    self.map.lock().remove(&self.key);
                }
            }
            let _in_flight_guard = InFlightGuard {
                map: in_flight_c,
                key: id_key,
            };

            let resp = match req.method.as_str() {
                "initialize" => ok_response(req_id, handle_initialize(&req.params)),
                "ping" => ok_response(req_id, json!({})),
                "tools/list" => ok_response(req_id, handle_tools_list()),
                "resources/list" => ok_response(req_id, handle_resources_list()),
                "resources/templates/list" => ok_response(req_id, json!({ "resourceTemplates": [] })),
                "resources/read" => match handle_resources_read(&req.params) {
                    Ok(v) => ok_response(req_id, v),
                    Err(e) => err_response(req_id, e.code, e.message),
                },
                "tools/call" => {
                    let Some(tool_name) = req.params.get("name").and_then(|v| v.as_str()) else {
                        let r = err_response(req_id, -32602, "Invalid params: missing string 'name'");
                        if let Ok(v) = serde_json::to_value(r) {
                            if !write_raw_json_line(&stdout_c, &v).await {
                                ctx_c.shutdown_notify.notify_waiters();
                            }
                        }
                        return;
                    };
                    let arguments = req
                        .params
                        .get("arguments")
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    let meta = req.params.get("_meta").cloned();

                    // 若客户端带 _meta.progressToken，建立实时进度转发协程（兼容完整通知帧与纯 params，且在最终响应前排空防乱序）
                    let (progress_tx, progress_handle) = if meta
                        .as_ref()
                        .and_then(|m| m.get("progressToken"))
                        .is_some()
                    {
                        let (tx, mut rx) = mpsc::channel::<Value>(32);
                        let stdout_p = Arc::clone(&stdout_c);
                        let ctx_p = Arc::clone(&ctx_c);
                        let handle = tokio::spawn(async move {
                            while let Some(payload) = rx.recv().await {
                                let notif = if payload.get("jsonrpc").is_some()
                                    && payload.get("method").and_then(|m| m.as_str())
                                        == Some("notifications/progress")
                                {
                                    payload
                                } else {
                                    json!({
                                        "jsonrpc": "2.0",
                                        "method": "notifications/progress",
                                        "params": payload,
                                    })
                                };
                                if !write_raw_json_line(&stdout_p, &notif).await {
                                    ctx_p.shutdown_notify.notify_waiters();
                                    break;
                                }
                            }
                        });
                        (Some(tx), Some(handle))
                    } else {
                        (None, None)
                    };

                    let out = tools::dispatch_tool_call(
                        &ctx_c,
                        tool_name,
                        arguments,
                        meta,
                        cancel_flag,
                        progress_tx,
                        request_received_at,
                        request_received_at_ms,
                    )
                    .await;
                    // 等进度队列彻底刷出后再发最终 RPC 响应，杜绝尾条通知乱序
                    if let Some(h) = progress_handle {
                        let _ = tokio::time::timeout(std::time::Duration::from_millis(500), h).await;
                    }
                    ok_response(
                        req_id,
                        out.into_mcp_result_with_limit(ctx_c.config.hard_response_bytes),
                    )
                }
                other => err_response(req_id, -32601, format!("Method not found: {other}")),
            };
            if let Ok(v) = serde_json::to_value(resp) {
                if !write_raw_json_line(&stdout_c, &v).await {
                    ctx_c.shutdown_notify.notify_waiters();
                }
            }
        });
    }

    // 优雅停机：立刻通知全部在飞请求取消并短等退出，再清理会话/任务与冷桥（绝不碰 detached launch/Agent Server）
    ctx.shutdown_flag.store(true, Ordering::SeqCst);
    {
        let map = in_flight.lock();
        for flag in map.values() {
            flag.store(true, Ordering::SeqCst);
        }
    }
    let drain_deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(2500);
    while !in_flight.lock().is_empty() && tokio::time::Instant::now() < drain_deadline {
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    ctx.shutdown().await;
}

async fn write_raw_json_line(stdout: &Arc<Mutex<tokio::io::Stdout>>, val: &Value) -> bool {
    if let Ok(mut s) = serde_json::to_string(val) {
        s.push('\n');
        let mut guard = stdout.lock().await;
        if guard.write_all(s.as_bytes()).await.is_err() {
            return false;
        }
        if guard.flush().await.is_err() {
            return false;
        }
    }
    true
}
