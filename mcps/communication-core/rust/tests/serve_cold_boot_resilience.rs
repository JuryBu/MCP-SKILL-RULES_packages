//! End-to-end regression suite for cold-boot startup resilience:
//! 1. Local HTTP MCP `listening` readiness MUST NOT be blocked by slow/stalled cloud relay bootstrap,
//!    and graceful shutdown while relay bootstrap is still in flight MUST exit cleanly with closed lease.
//! 2. `CoreEngine::await_relay_bridge` MUST wake up waiting cross-machine queries once async bootstrap
//!    attaches, return immediately (0ms) when relay is not configured, and exit immediately on shutdown.
//! 3. `ActiveRuntimeLease::acquire(--recover-terminated)` MUST recover stale `listening` locks via
//!    the authoritative OS TCP listener table in < 1.5s (no 4s Windows loopback SYN stall) while still
//!    failing closed when the previous port actually has an active listener.
//! 4. `comm-core launch --start` MUST succeed within a tight `readinessTimeoutMs` (3s) even when cloud
//!    relay handshake stalls for 5s+, and on genuine slow-startup timeout MUST record `child_still_starting`
//!    and `stderr_tail` diagnostics.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use comm_core::serve::config::ServiceConfig;
use comm_core::serve::engine::errors::EngineError;
use comm_core::serve::engine::{CoreEngine, RelayBridge};
use comm_core::serve::lease::{ActiveRuntimeLease, LeaseRecord};
use comm_core::serve::relay::crypto::sign_cluster_manifest;
use comm_core::serve::relay::{RelaySendRequest, RelaySendResult};
use comm_core::serve::store::{CoreStore, StoreIdentity};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};

fn comm_core_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_comm-core"))
}

fn clean_canon(path: &Path) -> String {
    let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = canon.to_string_lossy().to_string();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "{prefix}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// RAII guard guaranteeing spawned test child processes are always killed and reaped even on panic.
struct ChildGuard(Option<std::process::Child>);

impl ChildGuard {
    fn new(child: std::process::Child) -> Self {
        Self(Some(child))
    }

    fn as_mut(&mut self) -> &mut std::process::Child {
        self.0.as_mut().expect("child still owned")
    }

    fn take(&mut self) -> std::process::Child {
        self.0.take().expect("child still owned")
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Spawns a local TCP listener that accepts connections and holds them silently without replying,
/// deterministically forcing `CloudNodeConnection::connect` + `CloudRelayPool` `startup_wait` (5s)
/// to stall without depending on external routing or network state.
struct SilentStallServer {
    port: u16,
    stop: Arc<AtomicBool>,
    accepted: Arc<AtomicUsize>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl SilentStallServer {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind silent stall server");
        listener
            .set_nonblocking(true)
            .expect("set nonblocking on stall server");
        let port = listener.local_addr().unwrap().port();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let accepted = Arc::new(AtomicUsize::new(0));
        let accepted_bg = Arc::clone(&accepted);
        let handle = std::thread::spawn(move || {
            let mut held = Vec::new();
            while !stop_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        accepted_bg.fetch_add(1, Ordering::Relaxed);
                        held.push(stream);
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    Err(_) => break,
                }
            }
            drop(held);
        });
        Self {
            port,
            stop,
            accepted,
            handle: Some(handle),
        }
    }

    fn accepted_count(&self) -> usize {
        self.accepted.load(Ordering::Relaxed)
    }
}

impl Drop for SilentStallServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn write_stalled_cloud_fixture(
    root: &Path,
    stall_port: u16,
) -> (PathBuf, PathBuf, PathBuf, PathBuf, String) {
    let state_dir = root.join("actor-state");
    fs::create_dir_all(&state_dir).unwrap();
    let cfg_path = root.join("service.config.json");
    let ep_path = root.join("active-service.endpoint.json");
    let dep_path = root.join("deployment.json");
    let cloud_cfg_path = root.join("cloud-connection.json");
    let ring_path = root.join("relay-ring.sqlite");
    let staging_dir = root.join("cloud-staging");
    let token = "cold-boot-test-bearer-token-0123456789".to_string();

    let service_cfg = json!({
        "version": 1,
        "host": "127.0.0.1",
        "port": 0,
        "local_machine_id": "development",
        "delivery_timeout_ms": 5000,
        "principals": [{
            "id": "authorized-test-host",
            "token": token,
            "identity": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "cold-boot-principal"
            },
            "allowed_target_scopes": [
                { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                { "machine_id": "training", "host": "antigravity", "surface": "desktop" }
            ]
        }],
        "adapters": [],
        "targets": []
    });
    fs::write(&cfg_path, serde_json::to_string_pretty(&service_cfg).unwrap()).unwrap();

    let secret = "unit-test-cluster-secret-0123456789abcdef";
    let unsigned_manifest = json!({
        "epoch": 1,
        "nodes": [{
            "node_id": "stalled-node-1",
            "state": "ACTIVE",
            "priority": 100,
            "cert_sha256": "a".repeat(64),
            "endpoints": [{
                "host": "127.0.0.1",
                "port": stall_port,
                "high_bandwidth": true
            }]
        }],
        "tombstones": []
    });
    let signed_manifest = sign_cluster_manifest(secret, &unsigned_manifest).expect("sign manifest");
    let cloud_cfg = json!({
        "cluster_secret": secret,
        "manifest": signed_manifest,
        "endpoint_overrides": []
    });
    fs::write(&cloud_cfg_path, serde_json::to_string_pretty(&cloud_cfg).unwrap()).unwrap();

    let deployment = json!({
        "boards": {
            "enabled": true,
            "principalIds": ["authorized-test-host"],
            "peerMachineIds": ["training"]
        },
        "cloudRelay": {
            "enabled": true,
            "cloudConfigPath": clean_canon(&cloud_cfg_path),
            "ringStorePath": ring_path.to_string_lossy().to_string(),
            "stagingRoot": staging_dir.to_string_lossy().to_string(),
            "connectTimeoutMs": 4500
        }
    });
    fs::write(&dep_path, serde_json::to_string_pretty(&deployment).unwrap()).unwrap();
    (cfg_path, state_dir, ep_path, dep_path, token)
}

#[test]
fn serve_listening_is_not_blocked_by_stalled_cloud_relay_and_shuts_down_cleanly() {
    let tmp = TempDirGuard::new("comm-core-cold-boot-async");
    let stall = SilentStallServer::start();
    let (cfg_path, state_dir, ep_path, dep_path, token) =
        write_stalled_cloud_fixture(tmp.path(), stall.port);

    let t0 = Instant::now();
    let mut child = ChildGuard::new(
        Command::new(comm_core_bin())
            .args([
                "serve",
                "--config",
                &clean_canon(&cfg_path),
                "--state-dir",
                &clean_canon(&state_dir),
                "--endpoint-file",
                &format!("{}\\active-service.endpoint.json", clean_canon(tmp.path())),
                "--deployment",
                &clean_canon(&dep_path),
                "--recover-terminated",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn comm-core serve"),
    );

    let mut stdout_reader = BufReader::new(child.as_mut().stdout.take().expect("stdout pipe"));
    let mut banner_line = String::new();
    stdout_reader
        .read_line(&mut banner_line)
        .expect("read listening banner");
    let ready_elapsed = t0.elapsed();

    let banner: Value = serde_json::from_str(banner_line.trim())
        .unwrap_or_else(|e| panic!("invalid listening banner ({e}): {banner_line:?}"));
    assert_eq!(banner["event"], "listening");
    assert_eq!(banner["cloud_relay"]["status"], "bootstrapping");
    assert!(
        ready_elapsed < Duration::from_millis(2_500),
        "serve took {ready_elapsed:?} to emit listening — stalled cloud relay MUST NOT block local HTTP readiness!"
    );

    // Verify local MCP HTTP endpoint is immediately responsive while cloud relay is still stalled.
    let url = banner["url"].as_str().expect("listening url").to_string();
    let parsed_url = url::Url::parse(&url).expect("parse listening url");
    let host_port = format!(
        "{}:{}",
        parsed_url.host_str().unwrap(),
        parsed_url.port_or_known_default().unwrap()
    );
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let rpc_resp: Value = rt.block_on(async {
        use http_body_util::{BodyExt, Full};
        use hyper::Request;
        use hyper_util::rt::TokioIo;
        let stream = tokio::net::TcpStream::connect(&host_port)
            .await
            .expect("TCP connect to /mcp");
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .expect("HTTP/1.1 handshake");
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let body_bytes = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/list",
            "params": {}
        }))
        .unwrap();
        let req = Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("Host", &host_port)
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .body(Full::new(bytes::Bytes::from(body_bytes)))
            .unwrap();
        let resp = sender.send_request(req).await.expect("HTTP POST /mcp");
        assert_eq!(resp.status(), 200);
        let collected = resp.into_body().collect().await.unwrap().to_bytes();
        serde_json::from_slice::<Value>(&collected).expect("parse tools/list JSON")
    });
    assert!(
        rpc_resp
            .pointer("/result/tools")
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty()),
        "expected live tools/list immediately after listening, got: {rpc_resp}"
    );

    // Wait briefly so background bootstrap_cloud_relay actually opens TCP connection to SilentStallServer,
    // proving the fixture truly hit the stalled cloud handshake (not a silent config error).
    let wait_conn_t0 = Instant::now();
    while stall.accepted_count() == 0 && wait_conn_t0.elapsed() < Duration::from_secs(2) {
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(
        stall.accepted_count() >= 1,
        "expected background cloud relay bootstrap to actually dial SilentStallServer!"
    );

    // Trigger graceful shutdown WHILE cloud relay is still mid-bootstrap (well before 5s startup_wait).
    let shut_t0 = Instant::now();
    {
        let mut stdin = child.as_mut().stdin.take().expect("stdin");
        writeln!(stdin, "shutdown").expect("write shutdown");
        stdin.flush().expect("flush shutdown");
    }
    let mut owned_child = child.take();
    let status = owned_child.wait().expect("wait child");
    let shut_elapsed = shut_t0.elapsed();
    assert!(
        status.success(),
        "expected graceful exit code 0 during in-flight relay bootstrap, got {status}"
    );
    assert!(
        shut_elapsed < Duration::from_secs(3),
        "shutdown during stalled relay bootstrap took too long: {shut_elapsed:?}"
    );

    // Check sanitized startup_timing JSON on stderr (must contain timings, must NOT leak secret or paths).
    let mut stderr_text = String::new();
    std::io::Read::read_to_string(
        &mut owned_child.stderr.take().expect("stderr"),
        &mut stderr_text,
    )
    .unwrap();
    let timing_line = stderr_text
        .lines()
        .find(|ln| ln.contains("\"startup_timing\""))
        .unwrap_or_else(|| panic!("missing startup_timing in stderr: {stderr_text}"));
    let timing: Value = serde_json::from_str(timing_line).expect("parse startup_timing");
    assert_eq!(timing["cloud_relay_async"], true);
    assert!(timing["lease_ms"].is_u64());
    assert!(timing["open_ms"].is_u64());
    assert!(timing["quick_check_ms"].is_u64());
    assert!(timing["total_ms"].is_u64());
    assert!(
        !timing_line.contains("cold-boot-test-bearer-token")
            && !timing_line.contains("unit-test-cluster-secret"),
        "startup_timing must never leak secrets: {timing_line}"
    );

    // Verify clean lease closure on disk.
    let ep_rec: Value =
        serde_json::from_str(&fs::read_to_string(&ep_path).expect("read ep")).unwrap();
    assert_eq!(ep_rec["state"], "closed");
    assert!(ep_rec["closed_at"].as_str().is_some());
    assert!(
        !PathBuf::from(format!("{}.runtime-lock", ep_path.to_string_lossy())).exists(),
        "endpoint runtime-lock should be removed on clean close"
    );
}

struct DummyRelayBridge;

impl RelayBridge for DummyRelayBridge {
    fn send_frame(
        &self,
        _req: RelaySendRequest,
    ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>> {
        Box::pin(async {
            Ok(RelaySendResult {
                relay_id: "rly-dummy".to_string(),
                transport_mode: "cloud".to_string(),
                node_id: Some("dummy".to_string()),
                bundle_id: None,
            })
        })
    }

    fn query_remote_status(
        &self,
        _target_machine: &str,
        _target: &StoreIdentity,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Ok(json!({ "ok": true })) })
    }

    fn query_remote_list(
        &self,
        _target_machine: &str,
        _host: &str,
        _surface: &str,
        _limit: usize,
        _query: Option<&str>,
        _cursor: Option<&str>,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Ok(json!({ "items": [] })) })
    }

    fn query_remote_snapshot(
        &self,
        _target_machine: &str,
        _caller: &StoreIdentity,
        _target: &StoreIdentity,
        _max_turns: usize,
    ) -> BoxFuture<'static, Result<Value, EngineError>> {
        Box::pin(async { Ok(json!({ "messages": [] })) })
    }
}

#[tokio::test]
async fn await_relay_bridge_wakes_on_attach_returns_zero_ms_when_disabled_and_honors_shutdown() {
    let store = CoreStore::open_in_memory().unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "version": 1,
        "host": "127.0.0.1",
        "port": 0,
        "local_machine_id": "development",
        "delivery_timeout_ms": 5000,
        "principals": [{
            "id": "p1",
            "token": "tok-0123456789",
            "identity": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "p1-conv"
            },
            "allowed_target_scopes": []
        }],
        "adapters": [],
        "targets": []
    }))
    .unwrap();
    let tmp = TempDirGuard::new("comm-core-await-bridge");
    let engine = CoreEngine::build(store, cfg, tmp.path().to_path_buf(), None).unwrap();

    // 1) Not pending -> returns None immediately (< 50ms) even with 5s budget
    let t0 = Instant::now();
    assert!(engine.await_relay_bridge(Duration::from_secs(5)).await.is_none());
    assert!(t0.elapsed() < Duration::from_millis(50));

    // 2) Pending -> wakes up promptly when attach_relay_bridge is called
    engine.mark_relay_bootstrap_pending();
    let engine_bg = Arc::clone(&engine);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(120)).await;
        engine_bg.attach_relay_bridge(Arc::new(DummyRelayBridge));
    });
    let t1 = Instant::now();
    assert!(engine.await_relay_bridge(Duration::from_secs(5)).await.is_some());
    assert!(t1.elapsed() < Duration::from_secs(1));

    // 3) Pending + shutdown cancelled -> returns immediately (< 100ms) instead of blocking shutdown
    let store2 = CoreStore::open_in_memory().unwrap();
    let engine2 = CoreEngine::build(
        store2,
        (*engine.config).clone(),
        tmp.path().to_path_buf(),
        None,
    )
    .unwrap();
    engine2.mark_relay_bootstrap_pending();
    let engine2_bg = Arc::clone(&engine2);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        engine2_bg.shutdown.cancel();
    });
    let t2 = Instant::now();
    assert!(engine2.await_relay_bridge(Duration::from_secs(5)).await.is_none());
    assert!(t2.elapsed() < Duration::from_millis(500));

    // 4) Pending + finish_relay_bootstrap (failed/disabled bootstrap) -> wakes immediately with None
    let store3 = CoreStore::open_in_memory().unwrap();
    let engine3 = CoreEngine::build(
        store3,
        (*engine.config).clone(),
        tmp.path().to_path_buf(),
        None,
    )
    .unwrap();
    engine3.mark_relay_bootstrap_pending();
    let engine3_bg = Arc::clone(&engine3);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        engine3_bg.finish_relay_bootstrap();
    });
    let t3 = Instant::now();
    assert!(engine3.await_relay_bridge(Duration::from_secs(5)).await.is_none());
    assert!(t3.elapsed() < Duration::from_millis(500));
    assert!(!engine3.is_relay_bootstrap_pending());

    // 5) Fast-path TOCTOU & zero-budget check: attached bridge MUST be returned even with budget=0
    assert!(engine.await_relay_bridge(Duration::ZERO).await.is_some());
}

#[cfg(windows)]
#[test]
fn recover_stale_listening_lease_uses_fast_os_listener_check_and_still_rejects_live_port() {
    let tmp = TempDirGuard::new("comm-core-fast-lease");
    let state_dir = tmp.path().join("actor-state");
    fs::create_dir_all(&state_dir).unwrap();
    let cfg = tmp.path().join("config.json");
    let ep = tmp.path().join("endpoint.json");
    fs::write(&cfg, b"{}").unwrap();

    // Pick a definitely-closed ephemeral port
    let closed_port = {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };

    let cfg_c = clean_canon(&cfg);
    let st_c = clean_canon(&state_dir);
    let ep_c = format!("{}\\endpoint.json", clean_canon(tmp.path()));

    let stale_listening = LeaseRecord {
        version: 1,
        state: "listening".to_string(),
        owner_id: "stale-owner-cold-boot".to_string(),
        pid: 999_991,
        config_path: cfg_c.clone(),
        state_dir: st_c.clone(),
        endpoint_file: ep_c.clone(),
        started_at: "2026-01-01T00:00:00.000Z".to_string(),
        url: Some(format!("http://127.0.0.1:{closed_port}/mcp")),
        closed_at: None,
    };
    let stale_text = serde_json::to_string(&stale_listening).unwrap();
    fs::write(&ep, &stale_text).unwrap();
    fs::write(format!("{ep_c}.runtime-lock"), &stale_text).unwrap();
    fs::write(format!("{st_c}.runtime-lock"), &stale_text).unwrap();

    // Fast path MUST complete far below Windows loopback SYN retransmit (~2s per family / ~4.2s total)
    let t0 = Instant::now();
    let mut lease =
        ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, true).expect("recover stale lease");
    let elapsed = t0.elapsed();
    assert!(
        elapsed < Duration::from_millis(1_000),
        "stale lease recovery took {elapsed:?} — OS listener fast path should finish in <1s!"
    );
    lease.close().unwrap();

    // Bad-case (Fail-Closed): when previous port actually has an active listener, MUST reject!
    let live_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let live_port = live_listener.local_addr().unwrap().port();
    let active_port_rec = LeaseRecord {
        version: 1,
        state: "listening".to_string(),
        owner_id: "stale-owner-live-port".to_string(),
        pid: 999_992,
        config_path: cfg_c,
        state_dir: st_c.clone(),
        endpoint_file: ep_c.clone(),
        started_at: "2026-01-01T00:00:00.000Z".to_string(),
        url: Some(format!("http://127.0.0.1:{live_port}/mcp")),
        closed_at: None,
    };
    let active_text = serde_json::to_string(&active_port_rec).unwrap();
    fs::write(&ep, &active_text).unwrap();
    fs::write(format!("{ep_c}.runtime-lock"), &active_text).unwrap();
    fs::write(format!("{st_c}.runtime-lock"), &active_text).unwrap();

    let rejected = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, true);
    assert!(
        rejected.is_err(),
        "acquire MUST fail closed when previous port still has an active IPv4 OS listener"
    );
    drop(live_listener);

    // Bad-case 2 (IPv6 Fail-Closed): active `[::1]` listener on the previous port MUST also reject!
    if let Ok(live_v6) = TcpListener::bind("[::1]:0") {
        let live_v6_port = live_v6.local_addr().unwrap().port();
        let active_v6_rec = LeaseRecord {
            version: 1,
            state: "listening".to_string(),
            owner_id: "stale-owner-live-v6-port".to_string(),
            pid: 999_993,
            config_path: clean_canon(&cfg),
            state_dir: st_c.clone(),
            endpoint_file: ep_c.clone(),
            started_at: "2026-01-01T00:00:00.000Z".to_string(),
            url: Some(format!("http://[::1]:{live_v6_port}/mcp")),
            closed_at: None,
        };
        let active_v6_text = serde_json::to_string(&active_v6_rec).unwrap();
        fs::write(&ep, &active_v6_text).unwrap();
        fs::write(format!("{ep_c}.runtime-lock"), &active_v6_text).unwrap();
        fs::write(format!("{st_c}.runtime-lock"), &active_v6_text).unwrap();

        let rejected_v6 = ActiveRuntimeLease::acquire(&cfg, &state_dir, &ep, true);
        assert!(
            rejected_v6.is_err(),
            "acquire MUST fail closed when previous port still has an active IPv6 [::1] OS listener"
        );
        drop(live_v6);
    }
}

#[cfg(windows)]
#[test]
fn launch_start_succeeds_under_3s_despite_5s_cloud_stall_and_diagnoses_true_starting_timeout() {
    let sid_out = Command::new("whoami").arg("/user").output().expect("whoami");
    let sid_text = String::from_utf8_lossy(&sid_out.stdout);
    let sid = sid_text
        .split_whitespace()
        .find(|t| t.starts_with("S-1-5-"))
        .expect("current SID")
        .to_string();

    // Part 1: `comm-core launch --start` with 3s readinessTimeoutMs + 5s stalled cloud relay
    // Old synchronous bootstrap would ALWAYS time out & self-abort (exit 3); fixed async bootstrap succeeds < 2.5s!
    let tmp = TempDirGuard::new("comm-core-launch-cold-boot");
    let stall = SilentStallServer::start();
    let (cfg_path, state_dir, ep_path, dep_path, _token) =
        write_stalled_cloud_fixture(tmp.path(), stall.port);

    let bin = comm_core_bin();
    let bin_canon = clean_canon(&bin);
    let module_root = clean_canon(bin.parent().unwrap());
    let ep_canon = format!("{}\\active-service.endpoint.json", clean_canon(tmp.path()));
    let diag_log = tmp.path().join("startup-diagnostic.log");
    let spec_path = tmp.path().join("spec.json");
    let spec = json!({
        "node": bin_canon,
        "moduleRoot": module_root,
        "entry": bin_canon,
        "configPath": clean_canon(&cfg_path),
        "stateDir": clean_canon(&state_dir),
        "endpointFile": ep_canon,
        "userSid": sid,
        "mode": "rust_serve",
        "deploymentFile": clean_canon(&dep_path),
        "readinessTimeoutMs": 3000
    });
    fs::write(&spec_path, serde_json::to_string_pretty(&spec).unwrap()).unwrap();

    let t0 = Instant::now();
    let mut sup = ChildGuard::new(
        Command::new(&bin)
            .args([
                "launch",
                "--spec",
                &clean_canon(&spec_path),
                "--start",
                "--diagnostic-log",
                &diag_log.to_string_lossy(),
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn launch --start"),
    );

    let mut sup_out = BufReader::new(sup.as_mut().stdout.take().unwrap());
    let mut receipt_line = String::new();
    sup_out.read_line(&mut receipt_line).expect("read launch receipt");
    let elapsed = t0.elapsed();
    let receipt: Value = serde_json::from_str(receipt_line.trim())
        .unwrap_or_else(|e| panic!("invalid launch receipt ({e}): {receipt_line:?}"));
    assert_eq!(receipt["status"], "running", "receipt={receipt}");
    assert_eq!(receipt["started"], true);
    assert_eq!(receipt["readiness_timed_out"], false);
    assert!(
        elapsed < Duration::from_millis(2_800),
        "launch --start took {elapsed:?} despite async cloud relay"
    );

    // Cleanly terminate supervisor (KillOnClose Job terminates child serve too)
    drop(sup);
    // Wait briefly so endpoint file handles release before temp dir drop
    let _ = ep_path;
    std::thread::sleep(Duration::from_millis(150));

    // Resolve `node.exe` dynamically from PATH (never silently skip bad-case coverage!).
    let node_exe = {
        let out = Command::new("where.exe")
            .arg("node.exe")
            .output()
            .expect("locate node.exe via where.exe");
        assert!(
            out.status.success(),
            "node.exe must be available on PATH to run launch supervisor bad-case & deadline-edge tests"
        );
        let first = String::from_utf8_lossy(&out.stdout)
            .lines()
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        PathBuf::from(first)
    };
    assert!(node_exe.is_file(), "resolved node.exe does not exist: {node_exe:?}");

    // Part 2: Bad-case — genuine child stuck in `starting` past timeout records `child_still_starting: true`
    {
        let tmp2 = TempDirGuard::new("comm-core-launch-starting-timeout");
        let st2 = tmp2.path().join("actor-state");
        fs::create_dir_all(&st2).unwrap();
        let cfg2 = tmp2.path().join("cfg.json");
        fs::write(&cfg2, b"{}").unwrap();
        let entry2 = tmp2.path().join("slow-starting.mjs");
        fs::write(
            &entry2,
            r#"
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const getArg = name => args[args.indexOf(name) + 1];
const configPath = getArg("--config");
const stateDir = getArg("--state-dir");
const endpointFile = getArg("--endpoint-file");
const rec = JSON.stringify({
  version: 1,
  state: "starting",
  pid: process.pid,
  owner_id: "slow-starting-owner",
  started_at: new Date().toISOString(),
  config_path: configPath,
  state_dir: stateDir,
  endpoint_file: endpointFile,
});
writeFileSync(`${stateDir}.runtime-lock`, rec, "utf8");
writeFileSync(`${endpointFile}.runtime-lock`, rec, "utf8");
process.stderr.write('{"event":"startup_slow_phase","phase":"synthetic_stall","elapsed_ms":1200}\n');
setInterval(() => {}, 1000);
"#,
        )
        .unwrap();
        let ep2 = format!("{}\\endpoint.json", clean_canon(tmp2.path()));
        let diag2 = tmp2.path().join("diag2.log");
        let spec2_path = tmp2.path().join("spec2.json");
        let spec2 = json!({
            "node": clean_canon(&node_exe),
            "moduleRoot": clean_canon(tmp2.path()),
            "entry": clean_canon(&entry2),
            "configPath": clean_canon(&cfg2),
            "stateDir": clean_canon(&st2),
            "endpointFile": ep2,
            "userSid": sid,
            "nodeOptions": ["--max-old-space-size=64"],
            "readinessTimeoutMs": 1200
        });
        fs::write(&spec2_path, serde_json::to_string_pretty(&spec2).unwrap()).unwrap();

        let out2 = Command::new(&bin)
            .args([
                "launch",
                "--spec",
                &clean_canon(&spec2_path),
                "--start",
                "--diagnostic-log",
                &diag2.to_string_lossy(),
            ])
            .output()
            .expect("run slow-starting launch");
        assert_eq!(out2.status.code(), Some(3));
        let log_text = fs::read_to_string(&diag2).expect("read diag2");
        let abort_line = log_text
            .lines()
            .find(|ln| ln.contains("\"--readiness-abort\""))
            .unwrap_or_else(|| panic!("missing --readiness-abort line: {log_text}"));
        let abort_json: Value = serde_json::from_str(abort_line).unwrap();
        assert_eq!(abort_json["readiness_timed_out"], true);
        assert_eq!(abort_json["readiness_timeout_ms"], 1200);
        assert_eq!(abort_json["child_still_starting"], true);
        assert!(
            abort_json["stderr_tail"]
                .as_str()
                .unwrap_or("")
                .contains("synthetic_stall"),
            "expected startup_slow_phase in stderr_tail: {abort_json}"
        );
    }

    // Part 3: Deadline-edge race — child finishes publishing all three `listening` records and binds
    // HTTP BEFORE the deadline expires, WITHOUT printing stdout `listening` banner: supervisor MUST
    // recognize `running` via `inspect_core` and MUST NOT falsely abort the healthy child!
    {
        let tmp3 = TempDirGuard::new("comm-core-launch-deadline-edge");
        let st3 = tmp3.path().join("actor-state");
        fs::create_dir_all(&st3).unwrap();
        let cfg3 = tmp3.path().join("cfg.json");
        fs::write(&cfg3, b"{}").unwrap();
        let entry3 = tmp3.path().join("silent-listening.mjs");
        fs::write(
            &entry3,
            r#"
import http from "node:http";
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const getArg = name => args[args.indexOf(name) + 1];
const configPath = getArg("--config");
const stateDir = getArg("--state-dir");
const endpointFile = getArg("--endpoint-file");
const srv = http.createServer((_req, res) => { res.statusCode = 200; res.end("ok"); });
srv.listen(0, "127.0.0.1", () => {
  const port = srv.address().port;
  const rec = JSON.stringify({
    version: 1,
    state: "listening",
    pid: process.pid,
    owner_id: "deadline-edge-owner",
    started_at: new Date().toISOString(),
    config_path: configPath,
    state_dir: stateDir,
    endpoint_file: endpointFile,
    url: `http://127.0.0.1:${port}/mcp`,
  });
  writeFileSync(endpointFile, rec, "utf8");
  writeFileSync(`${stateDir}.runtime-lock`, rec, "utf8");
  writeFileSync(`${endpointFile}.runtime-lock`, rec, "utf8");
});
"#,
        )
        .unwrap();
        let ep3 = format!("{}\\endpoint.json", clean_canon(tmp3.path()));
        let diag3 = tmp3.path().join("diag3.log");
        let spec3_path = tmp3.path().join("spec3.json");
        let spec3 = json!({
            "node": clean_canon(&node_exe),
            "moduleRoot": clean_canon(tmp3.path()),
            "entry": clean_canon(&entry3),
            "configPath": clean_canon(&cfg3),
            "stateDir": clean_canon(&st3),
            "endpointFile": ep3,
            "userSid": sid,
            "nodeOptions": ["--max-old-space-size=64"],
            "readinessTimeoutMs": 1200
        });
        fs::write(&spec3_path, serde_json::to_string_pretty(&spec3).unwrap()).unwrap();

        let mut sup3 = ChildGuard::new(
            Command::new(&bin)
                .args([
                    "launch",
                    "--spec",
                    &clean_canon(&spec3_path),
                    "--start",
                    "--diagnostic-log",
                    &diag3.to_string_lossy(),
                ])
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn deadline-edge launch"),
        );
        let mut sup3_out = BufReader::new(sup3.as_mut().stdout.take().unwrap());
        let mut line3 = String::new();
        sup3_out.read_line(&mut line3).expect("read deadline-edge receipt");
        let rec3: Value = serde_json::from_str(line3.trim())
            .unwrap_or_else(|e| panic!("invalid deadline-edge receipt ({e}): {line3:?}"));
        assert_eq!(rec3["status"], "running", "rec3={rec3}");
        assert_eq!(rec3["started"], true, "rec3={rec3}");
        assert_eq!(rec3["readiness_timed_out"], false, "rec3={rec3}");
        drop(sup3);
        std::thread::sleep(Duration::from_millis(120));
        let log3 = fs::read_to_string(&diag3).unwrap_or_default();
        assert!(
            !log3.contains("\"--readiness-abort\""),
            "healthy deadline-edge child must NEVER be aborted: {log3}"
        );
    }
}

#[cfg(windows)]
#[test]
fn launch_recovers_from_interrupted_startup_dual_pid_split_end_to_end() {
    let sid_out = Command::new("whoami").arg("/user").output().expect("whoami");
    let sid_text = String::from_utf8_lossy(&sid_out.stdout);
    let sid = sid_text
        .split_whitespace()
        .find(|t| t.starts_with("S-1-5-"))
        .expect("current SID")
        .to_string();

    let tmp = TempDirGuard::new("comm-core-launch-dual-pid-split-e2e");
    let state_dir = tmp.path().join("actor-state");
    fs::create_dir_all(&state_dir).unwrap();
    let cfg_path = tmp.path().join("service.config.json");
    let ep_path = tmp.path().join("active-service.endpoint.json");
    let spec_path = tmp.path().join("spec.json");
    let diag_log = tmp.path().join("startup-diagnostic.log");

    let service_cfg = json!({
        "version": 1,
        "host": "127.0.0.1",
        "port": 0,
        "local_machine_id": "development",
        "delivery_timeout_ms": 5000,
        "principals": [{
            "id": "authorized-test-host",
            "token": "split-recovery-test-token-0123456789",
            "identity": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "split-recovery-principal"
            },
            "allowed_target_scopes": []
        }],
        "adapters": [],
        "targets": []
    });
    fs::write(&cfg_path, serde_json::to_string_pretty(&service_cfg).unwrap()).unwrap();

    // Seed a valid SQLite core database so the recovery path exercises the real existing-DB invariant.
    let db_path = state_dir.join("core.sqlite");
    drop(CoreStore::open(&db_path).expect("seed core.sqlite"));

    let closed_port = {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };

    let cfg_c = clean_canon(&cfg_path);
    let st_c = clean_canon(&state_dir);
    let ep_c = format!("{}\\active-service.endpoint.json", clean_canon(tmp.path()));

    // Recreate exact 2026-12-23 rapid-reboot disk state:
    // old dead `listening` endpoint.json + paired dead `starting` runtime locks from interrupted boot.
    let old_listening = LeaseRecord {
        version: 1,
        state: "listening".to_string(),
        owner_id: "fbf55e1b-old-dead-owner".to_string(),
        pid: 999_991,
        config_path: cfg_c.clone(),
        state_dir: st_c.clone(),
        endpoint_file: ep_c.clone(),
        started_at: "2026-01-01T00:00:00.000Z".to_string(),
        url: Some(format!("http://127.0.0.1:{closed_port}/mcp")),
        closed_at: None,
    };
    let interrupted_starting = LeaseRecord {
        version: 1,
        state: "starting".to_string(),
        owner_id: "a5b0896b-interrupted-boot-owner".to_string(),
        pid: 999_992,
        config_path: cfg_c.clone(),
        state_dir: st_c.clone(),
        endpoint_file: ep_c.clone(),
        started_at: "2026-01-02T00:00:00.000Z".to_string(),
        url: None,
        closed_at: None,
    };
    fs::write(&ep_path, serde_json::to_string(&old_listening).unwrap()).unwrap();
    fs::write(
        format!("{ep_c}.runtime-lock"),
        serde_json::to_string(&interrupted_starting).unwrap(),
    )
    .unwrap();
    fs::write(
        format!("{st_c}.runtime-lock"),
        serde_json::to_string(&interrupted_starting).unwrap(),
    )
    .unwrap();

    let bin = comm_core_bin();
    let bin_canon = clean_canon(&bin);
    let spec = json!({
        "node": bin_canon,
        "moduleRoot": clean_canon(bin.parent().unwrap()),
        "entry": bin_canon,
        "configPath": cfg_c,
        "stateDir": st_c,
        "endpointFile": ep_c,
        "userSid": sid,
        "mode": "rust_serve",
        "readinessTimeoutMs": 8000
    });
    fs::write(&spec_path, serde_json::to_string_pretty(&spec).unwrap()).unwrap();

    // Step 1: `launch --check` must classify as recoverable `terminated` instead of `scope-or-record-unreadable`.
    let check_out = Command::new(&bin)
        .args(["launch", "--spec", &clean_canon(&spec_path), "--check"])
        .output()
        .expect("run launch --check");
    assert_eq!(check_out.status.code(), Some(3));
    let check_json: Value = serde_json::from_slice(&check_out.stdout).expect("parse check json");
    assert_eq!(check_json["status"], "terminated", "check={check_json}");
    assert_eq!(
        check_json["reason"],
        "interrupted-startup-records-all-pids-absent-and-ports-closed"
    );

    // Step 2: `launch --start` must self-heal, spawn real `comm-core serve`, and reach `running`.
    let mut sup = ChildGuard::new(
        Command::new(&bin)
            .args([
                "launch",
                "--spec",
                &clean_canon(&spec_path),
                "--start",
                "--diagnostic-log",
                &diag_log.to_string_lossy(),
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn launch --start"),
    );
    let mut sup_out = BufReader::new(sup.as_mut().stdout.take().unwrap());
    let mut line = String::new();
    sup_out.read_line(&mut line).expect("read launch receipt");
    let receipt: Value = serde_json::from_str(line.trim())
        .unwrap_or_else(|e| panic!("invalid launch receipt ({e}): {line:?}"));
    assert_eq!(receipt["status"], "running", "receipt={receipt}");
    assert_eq!(receipt["started"], true, "receipt={receipt}");
    assert_eq!(receipt["readiness_timed_out"], false, "receipt={receipt}");
    let new_pid = receipt["pid"].as_u64().expect("running pid");
    assert_ne!(new_pid, 999_991);
    assert_ne!(new_pid, 999_992);

    // Verify all three runtime records now belong cleanly to the new live serve instance.
    for path in [
        ep_path.clone(),
        PathBuf::from(format!("{ep_c}.runtime-lock")),
        PathBuf::from(format!("{st_c}.runtime-lock")),
    ] {
        let rec: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read runtime record")).unwrap();
        assert_eq!(rec["state"], "listening", "path={path:?} rec={rec}");
        assert_eq!(rec["pid"].as_u64(), Some(new_pid), "path={path:?} rec={rec}");
    }

    drop(sup);
    std::thread::sleep(Duration::from_millis(150));

    // Step 3 (Fail-Closed E2E): Same dual-PID split shape, but old port is STILL actively bound ->
    // `launch --check` MUST return `uncertain` (`old-port-not-confirmed-closed`) and `--start` MUST refuse.
    let live_listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let live_port = live_listener.local_addr().unwrap().port();
    let old_live_port = LeaseRecord {
        url: Some(format!("http://127.0.0.1:{live_port}/mcp")),
        ..old_listening
    };
    fs::write(&ep_path, serde_json::to_string(&old_live_port).unwrap()).unwrap();
    fs::write(
        format!("{ep_c}.runtime-lock"),
        serde_json::to_string(&interrupted_starting).unwrap(),
    )
    .unwrap();
    fs::write(
        format!("{st_c}.runtime-lock"),
        serde_json::to_string(&interrupted_starting).unwrap(),
    )
    .unwrap();

    let blocked_check = Command::new(&bin)
        .args(["launch", "--spec", &clean_canon(&spec_path), "--check"])
        .output()
        .expect("run fail-closed launch --check");
    assert_eq!(blocked_check.status.code(), Some(3));
    let blocked_json: Value =
        serde_json::from_slice(&blocked_check.stdout).expect("parse blocked check");
    assert_eq!(blocked_json["status"], "uncertain", "blocked={blocked_json}");
    assert_eq!(blocked_json["reason"], "old-port-not-confirmed-closed");

    let blocked_start = Command::new(&bin)
        .args([
            "launch",
            "--spec",
            &clean_canon(&spec_path),
            "--start",
            "--diagnostic-log",
            &diag_log.to_string_lossy(),
        ])
        .output()
        .expect("run fail-closed launch --start");
    assert_eq!(blocked_start.status.code(), Some(3));
    let blocked_start_json: Value =
        serde_json::from_slice(&blocked_start.stdout).expect("parse blocked start");
    assert_eq!(blocked_start_json["status"], "uncertain");
    assert_eq!(blocked_start_json["started"], false);
    drop(live_listener);
}
