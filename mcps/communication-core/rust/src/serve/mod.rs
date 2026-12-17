//! Consolidated native Rust communication-core server (`comm-core serve`).
//! Replaces both `live-service` (~200 MB Node) and `launch-core.mjs` (~56 MB Node)
//! with a single ~15–25 MB native static binary sharing the exact 31-table `core.sqlite`.

use std::fs;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{SecondsFormat, Utc};
use clap::Args;
use serde_json::{json, Value};

const SLOW_STARTUP_PHASE_MS: u64 = 5_000;

struct RelayBootstrapGuard(Arc<CoreEngine>);

impl Drop for RelayBootstrapGuard {
    fn drop(&mut self) {
        self.0.finish_relay_bootstrap();
    }
}

/// Lightweight watchdog thread active ONLY prior to `listening`: emits a sanitized
/// `startup_phase_in_progress` line to stderr if any pre-listening phase stalls beyond
/// `SLOW_STARTUP_PHASE_MS`, so supervisor `--readiness-abort` captures the exact stalled phase.
struct StartupPhaseWatchdog {
    state: Arc<Mutex<(&'static str, Instant, bool)>>,
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl StartupPhaseWatchdog {
    fn start(initial_phase: &'static str) -> Self {
        let state = Arc::new(Mutex::new((initial_phase, Instant::now(), false)));
        let stop = Arc::new(AtomicBool::new(false));
        let st_bg = Arc::clone(&state);
        let stop_bg = Arc::clone(&stop);
        let handle = std::thread::Builder::new()
            .name("comm-core-boot-watchdog".to_string())
            .spawn(move || {
                while !stop_bg.load(Ordering::Acquire) {
                    std::thread::sleep(Duration::from_millis(250));
                    if stop_bg.load(Ordering::Acquire) {
                        break;
                    }
                    if let Ok(mut guard) = st_bg.lock() {
                        let elapsed_ms = guard.1.elapsed().as_millis() as u64;
                        if !guard.2 && elapsed_ms >= SLOW_STARTUP_PHASE_MS {
                            guard.2 = true;
                            let phase = guard.0;
                            drop(guard);
                            eprintln!(
                                "{}",
                                json!({
                                    "event": "startup_phase_in_progress",
                                    "phase": phase,
                                    "elapsed_ms": elapsed_ms,
                                })
                            );
                        }
                    }
                }
            })
            .ok();
        Self {
            state,
            stop,
            handle,
        }
    }

    fn set_phase(&self, phase: &'static str) {
        if let Ok(mut guard) = self.state.lock() {
            *guard = (phase, Instant::now(), false);
        }
    }

    fn finish(mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for StartupPhaseWatchdog {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

fn note_startup_phase(phase: &str, started: Instant) -> u64 {
    let elapsed_ms = started.elapsed().as_millis() as u64;
    if elapsed_ms >= SLOW_STARTUP_PHASE_MS {
        eprintln!(
            "{}",
            json!({
                "event": "startup_slow_phase",
                "phase": phase,
                "elapsed_ms": elapsed_ms,
            })
        );
    }
    elapsed_ms
}

pub mod channels;
pub mod config;
pub mod engine;
pub mod hosts;
pub mod http;
pub mod lease;
pub mod relay;
pub mod store;

use self::config::{DeploymentConfig, ServiceConfig};
use self::engine::{CoreEngine, EngineToolAdapter};
use self::http::{CoreHttpServerConfig, RunningMcpHttpServer};
use self::lease::ActiveRuntimeLease;
use self::store::CoreStore;

#[derive(Debug, Clone, Args)]
pub struct ServeArgs {
    /// Path to active-service.config.json.
    #[arg(long)]
    pub config: PathBuf,

    /// Path to actor-state directory (contains core.sqlite).
    #[arg(long)]
    pub state_dir: PathBuf,

    /// Path to active-service.endpoint.json.
    #[arg(long)]
    pub endpoint_file: PathBuf,

    /// Optional path to deployment JSON (boards / events / cloudRelay / alerts).
    #[arg(long)]
    pub deployment: Option<PathBuf>,

    /// Allow recovering a confirmed-terminated runtime lock cleanly.
    #[arg(long, default_value_t = false)]
    pub recover_terminated: bool,
}

#[cfg(windows)]
pub(crate) fn normalize_windows_process_priority() {
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetPriorityClass, SetPriorityClass, BELOW_NORMAL_PRIORITY_CLASS,
        IDLE_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS,
    };

    unsafe {
        let proc_handle = GetCurrentProcess();
        let cur_class = GetPriorityClass(proc_handle);
        if cur_class == BELOW_NORMAL_PRIORITY_CLASS || cur_class == IDLE_PRIORITY_CLASS {
            let _ = SetPriorityClass(proc_handle, NORMAL_PRIORITY_CLASS);
        }

        // Windows Task Scheduler defaults to `<Priority>7</Priority>`, which also lowers
        // ProcessIoPriority (33 -> Low=1) and ProcessPagePriority (39 -> Low=2), starving
        // SQLite WAL checkpoints under concurrent disk copies. Restore to standard Normal
        // (IoPriority=2, PagePriority=5) only when below normal; never elevate above Normal.
        type NtQueryInfoProc = unsafe extern "system" fn(
            HANDLE,
            u32,
            *mut core::ffi::c_void,
            u32,
            *mut u32,
        ) -> i32;
        type NtSetInfoProc = unsafe extern "system" fn(
            HANDLE,
            u32,
            *const core::ffi::c_void,
            u32,
        ) -> i32;

        let ntdll_w: Vec<u16> = "ntdll.dll\0".encode_utf16().collect();
        let hmod = GetModuleHandleW(ntdll_w.as_ptr());
        if hmod.is_null() {
            return;
        }
        let q_ptr = GetProcAddress(hmod, b"NtQueryInformationProcess\0".as_ptr());
        let s_ptr = GetProcAddress(hmod, b"NtSetInformationProcess\0".as_ptr());
        if let (Some(q_fn), Some(s_fn)) = (q_ptr, s_ptr) {
            let nt_query: NtQueryInfoProc = core::mem::transmute(q_fn);
            let nt_set: NtSetInfoProc = core::mem::transmute(s_fn);

            const PROCESS_IO_PRIORITY: u32 = 33;
            const IO_PRIORITY_NORMAL: u32 = 2;
            let mut io_prio: u32 = 0;
            let mut ret_len: u32 = 0;
            if nt_query(
                proc_handle,
                PROCESS_IO_PRIORITY,
                (&mut io_prio as *mut u32).cast(),
                core::mem::size_of::<u32>() as u32,
                &mut ret_len,
            ) == 0
                && ret_len == core::mem::size_of::<u32>() as u32
                && io_prio < IO_PRIORITY_NORMAL
            {
                let normal = IO_PRIORITY_NORMAL;
                let _ = nt_set(
                    proc_handle,
                    PROCESS_IO_PRIORITY,
                    (&normal as *const u32).cast(),
                    core::mem::size_of::<u32>() as u32,
                );
            }

            const PROCESS_PAGE_PRIORITY: u32 = 39;
            const MEMORY_PRIORITY_NORMAL: u32 = 5;
            let mut page_prio: u32 = 0;
            ret_len = 0;
            if nt_query(
                proc_handle,
                PROCESS_PAGE_PRIORITY,
                (&mut page_prio as *mut u32).cast(),
                core::mem::size_of::<u32>() as u32,
                &mut ret_len,
            ) == 0
                && ret_len == core::mem::size_of::<u32>() as u32
                && page_prio < MEMORY_PRIORITY_NORMAL
            {
                let normal = MEMORY_PRIORITY_NORMAL;
                let _ = nt_set(
                    proc_handle,
                    PROCESS_PAGE_PRIORITY,
                    (&normal as *const u32).cast(),
                    core::mem::size_of::<u32>() as u32,
                );
            }
        }
    }
}

#[cfg(not(windows))]
pub(crate) fn normalize_windows_process_priority() {}

pub async fn run(args: ServeArgs) -> i32 {
    normalize_windows_process_priority();
    match run_inner(args).await {
        Ok(()) => 0,
        Err(err) => {
            eprintln!(
                "{}",
                json!({
                    "event": "serve_start_failed",
                    "message": err,
                })
            );
            1
        }
    }
}

async fn run_inner(args: ServeArgs) -> Result<(), String> {
    let boot_started = Instant::now();
    let boot_watchdog = StartupPhaseWatchdog::start("config_load");
    let config = ServiceConfig::load_from_path(&args.config)?;
    let deployment = match args.deployment {
        Some(ref p) => Some(DeploymentConfig::load_from_path(p)?),
        None => None,
    };

    fs::create_dir_all(&args.state_dir)
        .map_err(|e| format!("failed to create state_dir: {e}"))?;

    // 1) Acquire exclusive three-record runtime lease before touching SQLite
    boot_watchdog.set_phase("lease_acquire");
    let t_lease = Instant::now();
    let mut lease = ActiveRuntimeLease::acquire(
        &args.config,
        &args.state_dir,
        &args.endpoint_file,
        args.recover_terminated,
    )
    .map_err(|e| format!("lease acquire failed: {e}"))?;
    let lease_ms = note_startup_phase("lease_acquire", t_lease);

    // 2) Open & validate 31-table CoreStore + recover any interrupted in-flight deliveries
    boot_watchdog.set_phase("sqlite_open");
    let t_open = Instant::now();
    let db_path = args.state_dir.join("core.sqlite");
    let mut store = if db_path.exists() {
        CoreStore::open_existing(&db_path).map_err(|e| format!("open_existing core.sqlite: {e}"))?
    } else {
        CoreStore::open(&db_path).map_err(|e| format!("open core.sqlite: {e}"))?
    };
    let open_ms = note_startup_phase("sqlite_open", t_open);

    boot_watchdog.set_phase("sqlite_quick_check");
    let t_qc = Instant::now();
    store
        .quick_check()
        .map_err(|e| format!("core.sqlite quick_check failed: {e}"))?;
    let quick_check_ms = note_startup_phase("sqlite_quick_check", t_qc);

    boot_watchdog.set_phase("sqlite_recover");
    let t_recover = Instant::now();
    let now_iso = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let now_ms = Utc::now().timestamp_millis();
    for round in 0..20 {
        match store.recover_interrupted_deliveries(&now_iso, 500) {
            Ok(0) => break,
            Ok(_) => {
                if round == 19 {
                    eprintln!(
                        "{}",
                        json!({
                            "event": "startup_recovery_warn",
                            "step": "recover_interrupted_deliveries",
                            "message": "reached 20-round cap while interrupted deliveries remained",
                        })
                    );
                }
            }
            Err(err) => {
                eprintln!(
                    "{}",
                    json!({
                        "event": "startup_recovery_warn",
                        "step": "recover_interrupted_deliveries",
                        "message": err.to_string(),
                    })
                );
                break;
            }
        }
    }
    if let Err(err) = store.recover_relay_dispatches() {
        eprintln!(
            "{}",
            json!({
                "event": "startup_recovery_warn",
                "step": "recover_relay_dispatches",
                "message": err.to_string(),
            })
        );
    }
    if let Err(err) = store.recover_relay_acks(now_ms) {
        eprintln!(
            "{}",
            json!({
                "event": "startup_recovery_warn",
                "step": "recover_relay_acks",
                "message": err.to_string(),
            })
        );
    }
    if let Err(err) = store.recover_interrupted_event_deliveries(now_ms) {
        eprintln!(
            "{}",
            json!({
                "event": "startup_recovery_warn",
                "step": "recover_interrupted_event_deliveries",
                "message": err.to_string(),
            })
        );
    }
    if let Err(err) = store.recover_interrupted_board_sync(now_ms, 60_000) {
        eprintln!(
            "{}",
            json!({
                "event": "startup_recovery_warn",
                "step": "recover_interrupted_board_sync",
                "message": err.to_string(),
            })
        );
    }
    let recover_ms = note_startup_phase("sqlite_recover", t_recover);

    // 3) Build consolidated CoreEngine (keep local HTTP readiness decoupled from external cloud I/O)
    boot_watchdog.set_phase("engine_build");
    let t_engine = Instant::now();
    let credentials = config.build_credentials()?;
    let bind_port = config.port;
    let engine = CoreEngine::build(store, config, args.state_dir.clone(), deployment.clone())?;
    let engine_ms = note_startup_phase("engine_build", t_engine);

    let should_bootstrap_relay = deployment
        .as_ref()
        .and_then(|d| d.cloud_relay.as_ref())
        .is_some_and(|c| c.enabled && c.cloud_config_path.is_some());
    if should_bootstrap_relay {
        engine.mark_relay_bootstrap_pending();
    }

    // 4) Bind stateless MCP HTTP server & publish active-service.endpoint.json BEFORE external cloud relay bootstrap
    boot_watchdog.set_phase("http_bind");
    let t_bind = Instant::now();
    let handler = Arc::new(EngineToolAdapter(Arc::clone(&engine)));
    let http_cfg = CoreHttpServerConfig {
        host: engine.config.host.clone(),
        port: bind_port,
        include_contacts: engine.address_book.is_some(),
        include_multi_recipient: engine.config.multi_recipient_enabled,
        include_boards: engine.boards_config.as_ref().is_some_and(|b| b.enabled),
        include_events: engine.events_config.as_ref().is_some_and(|e| e.enabled),
        ..CoreHttpServerConfig::default()
    };
    let http_server = RunningMcpHttpServer::bind_with_config(http_cfg, credentials, handler).await?;
    let listening_url = http_server.url.clone();
    let bind_ms = note_startup_phase("http_bind", t_bind);

    boot_watchdog.set_phase("lease_publish");
    let t_publish = Instant::now();
    lease
        .publish(&listening_url)
        .map_err(|e| format!("lease publish failed: {e}"))?;
    let publish_ms = note_startup_phase("lease_publish", t_publish);
    boot_watchdog.finish();

    // Emit sanitized startup phase timing on stderr (no paths/secrets/PII) so slow cold boots are diagnosable.
    eprintln!(
        "{}",
        json!({
            "event": "startup_timing",
            "lease_ms": lease_ms,
            "open_ms": open_ms,
            "quick_check_ms": quick_check_ms,
            "recover_ms": recover_ms,
            "engine_ms": engine_ms,
            "bind_ms": bind_ms,
            "publish_ms": publish_ms,
            "total_ms": boot_started.elapsed().as_millis() as u64,
            "cloud_relay_async": should_bootstrap_relay,
        })
    );

    // Emit machine-readable listening banner on stdout (matches launch-core / live-service contract)
    let banner = json!({
        "event": "listening",
        "url": listening_url,
        "pid": std::process::id(),
        "runtime": "comm-core-rust",
        "cloud_relay": if should_bootstrap_relay {
            json!({ "status": "bootstrapping" })
        } else {
            Value::Null
        },
    });
    let _ = writeln!(std::io::stdout(), "{banner}");
    let _ = std::io::stdout().flush();

    // 4b) Start local background dispatch/event loops & asynchronous native Rust CloudRelay bootstrap
    let mut bg_handles = engine.spawn_background_loops();
    let mut relay_bootstrap_handle = if should_bootstrap_relay {
        let engine_bg = Arc::clone(&engine);
        let dep_bg = deployment.clone().expect("deployment present when should_bootstrap_relay");
        // Construct RAII guard BEFORE spawning so `finish_relay_bootstrap()` still runs even if the task
        // is aborted or dropped before its first poll.
        let relay_guard = RelayBootstrapGuard(Arc::clone(&engine_bg));
        Some(tokio::spawn(async move {
            let _guard = relay_guard;
            let t_relay = Instant::now();
            match engine::relay_bridge::bootstrap_cloud_relay(&engine_bg, &dep_bg).await {
                Ok(Some((bridge, handles))) => {
                    eprintln!(
                        "{}",
                        json!({
                            "event": "cloud_relay_ready",
                            "elapsed_ms": t_relay.elapsed().as_millis() as u64,
                        })
                    );
                    Some((bridge, handles))
                }
                Ok(None) => None,
                Err(err) => {
                    eprintln!(
                        "{}",
                        json!({
                            "event": "cloud_relay_bootstrap_warn",
                            "elapsed_ms": t_relay.elapsed().as_millis() as u64,
                            "message": err,
                        })
                    );
                    None
                }
            }
        }))
    } else {
        None
    };

    // 5) Wait for graceful shutdown signal (Ctrl+C, SIGTERM, Windows close/shutdown, or stdin command)
    wait_for_shutdown_signal().await;

    // 6) Deterministic graceful drain & lease closure (bounded <= 4s total, well within launch's 8s cap)
    engine.shutdown.cancel();
    http_server.close_and_wait().await;
    let drain_deadline = tokio::time::Instant::now() + Duration::from_millis(3_500);
    if let Some(mut handle) = relay_bootstrap_handle.take() {
        match tokio::time::timeout(Duration::from_millis(1_800), &mut handle).await {
            Ok(Ok(Some((bridge, mut relay_handles)))) => {
                let _ = tokio::time::timeout(Duration::from_secs(2), bridge.close()).await;
                bg_handles.append(&mut relay_handles);
            }
            Ok(_) => {}
            Err(_) => {
                handle.abort();
                let _ = handle.await;
            }
        }
    }
    if !bg_handles.is_empty() {
        let remaining = drain_deadline
            .saturating_duration_since(tokio::time::Instant::now())
            .min(Duration::from_secs(2));
        let timed_out = if remaining.is_zero() {
            true
        } else {
            tokio::time::timeout(remaining, futures_util::future::join_all(bg_handles.iter_mut()))
                .await
                .is_err()
        };
        if timed_out {
            for handle in &bg_handles {
                if !handle.is_finished() {
                    handle.abort();
                }
            }
        }
    }
    drop(bg_handles);
    // Wait briefly for any in-flight `with_store` / serialized blocking SQLite write task
    // to finish and release the store gate before closing the runtime lease.
    engine.wait_store_idle(Duration::from_millis(800)).await;
    drop(engine);
    let _ = lease.close();
    drop(lease);
    Ok(())
}

async fn wait_for_shutdown_signal() {
    // Use a dedicated OS thread instead of `tokio::io::stdin()` so a blocked stdin read
    // never blocks `tokio::runtime::Runtime::drop` during shutdown.
    let (stdin_tx, stdin_rx) = tokio::sync::oneshot::channel::<()>();
    let _ = std::thread::Builder::new()
        .name("comm-core-stdin-watcher".to_string())
        .spawn(move || {
            let stdin = std::io::stdin();
            let mut lock = stdin.lock();
            let mut line = String::new();
            loop {
                line.clear();
                match lock.read_line(&mut line) {
                    Ok(0) => break, // EOF in detached service mode: exit silently without triggering shutdown
                    Ok(_) => {
                        let cmd = line.trim();
                        if cmd.eq_ignore_ascii_case("shutdown")
                            || cmd.eq_ignore_ascii_case("exit")
                            || cmd.eq_ignore_ascii_case("quit")
                        {
                            let _ = stdin_tx.send(());
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

    let stdin_shutdown = async move {
        if stdin_rx.await.is_err() {
            // Keep pending if stdin reached EOF in detached background service mode
            std::future::pending::<()>().await;
        }
    };

    #[cfg(windows)]
    {
        let mut ctrl_c = tokio::signal::windows::ctrl_c().ok();
        let mut ctrl_break = tokio::signal::windows::ctrl_break().ok();
        let mut ctrl_close = tokio::signal::windows::ctrl_close().ok();
        let mut ctrl_shutdown = tokio::signal::windows::ctrl_shutdown().ok();

        tokio::select! {
            _ = async {
                if let Some(ref mut s) = ctrl_c { s.recv().await; } else { std::future::pending::<()>().await; }
            } => {}
            _ = async {
                if let Some(ref mut s) = ctrl_break { s.recv().await; } else { std::future::pending::<()>().await; }
            } => {}
            _ = async {
                if let Some(ref mut s) = ctrl_close { s.recv().await; } else { std::future::pending::<()>().await; }
            } => {}
            _ = async {
                if let Some(ref mut s) = ctrl_shutdown { s.recv().await; } else { std::future::pending::<()>().await; }
            } => {}
            _ = stdin_shutdown => {}
        }
    }

    #[cfg(not(windows))]
    {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = stdin_shutdown => {}
        }
    }
}
