#![cfg(windows)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn comm_core_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_comm-core"))
}

fn find_node_exe() -> Option<PathBuf> {
    let default_path = PathBuf::from(r"C:\Program Files\nodejs\node.exe");
    if default_path.is_file() {
        return Some(default_path);
    }
    None
}

fn current_sid_via_whoami() -> String {
    let out = Command::new("whoami")
        .arg("/user")
        .output()
        .expect("whoami /user failed");
    let text = String::from_utf8_lossy(&out.stdout);
    for token in text.split_whitespace() {
        if token.starts_with("S-1-5-") {
            return token.to_string();
        }
    }
    panic!("failed to parse SID from whoami /user: {text}");
}

fn clean_canon(path: &Path) -> String {
    let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = canon.to_string_lossy().to_string();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

#[test]
fn discover_ag_returns_valid_json_array_for_missing_and_self_process() {
    let bin = comm_core_bin();

    // 1) Non-existent executable path -> empty JSON array []
    let out = Command::new(&bin)
        .args(["discover-ag", "--executable-path", r"C:\NonExistent\Programs\Antigravity\resources\bin\language_server.exe"])
        .output()
        .expect("discover-ag execution failed");
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let parsed: serde_json::Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(parsed, serde_json::json!([]));

    // 2) Current test process executable -> finds ourselves with valid pid & created_ms
    let self_exe = std::env::current_exe().expect("current_exe");
    let out2 = Command::new(&bin)
        .args(["discover-ag", "--executable-path", &self_exe.to_string_lossy()])
        .output()
        .expect("discover-ag self execution failed");
    assert!(out2.status.success());
    let items: Vec<serde_json::Value> = serde_json::from_slice(&out2.stdout).expect("valid JSON array");
    let my_pid = std::process::id() as u64;
    let me = items.iter().find(|item| item["pid"].as_u64() == Some(my_pid));
    assert!(me.is_some(), "expected current test process PID {my_pid} in discover-ag output: {items:?}");
    assert!(me.unwrap()["created_ms"].as_i64().unwrap_or(0) > 1_700_000_000_000);
}

#[test]
fn launch_start_check_dedupe_and_exit_diagnostic_in_temp() {
    let Some(node_exe) = find_node_exe() else {
        return;
    };
    let bin = comm_core_bin();
    let sid = current_sid_via_whoami();

    let tmp = std::env::temp_dir().join(format!(
        "comm-core-launch-int-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&tmp);
    let state_dir = tmp.join("actor-state");
    fs::create_dir_all(&state_dir).unwrap();

    let cfg_path = tmp.join("config.json");
    let ep_path = tmp.join("endpoint.json");
    let entry_path = tmp.join("fake-core.mjs");
    let stop_flag = tmp.join("stop.flag");
    let diag_log = tmp.join("startup-diagnostic.log");
    let spec_path = tmp.join("launcher-spec.json");

    fs::write(&cfg_path, b"{}").unwrap();

    // Fake core service: binds loopback port, writes 3 valid records, prints {"event":"listening"},
    // exits with code 42 once stop.flag appears.
    let fake_core_js = r#"
import { createServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";

const args = process.argv.slice(2);
const getArg = name => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : null;
};
const configPath = getArg("--config");
const stateDir = getArg("--state-dir");
const endpointFile = getArg("--endpoint-file");
const stopFlag = join(dirname(configPath), "stop.flag");

const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
});

server.listen(0, "127.0.0.1", () => {
  const port = server.address().port;
  const rec = JSON.stringify({
    version: 1,
    state: "listening",
    pid: process.pid,
    owner_id: "fake-owner-1",
    started_at: new Date().toISOString(),
    url: `http://127.0.0.1:${port}/mcp`,
    config_path: configPath,
    state_dir: stateDir,
    endpoint_file: endpointFile,
  });
  writeFileSync(endpointFile, rec, "utf8");
  writeFileSync(`${endpointFile}.runtime-lock`, rec, "utf8");
  writeFileSync(`${stateDir}.runtime-lock`, rec, "utf8");
  // R1 bad-case: emit raw invalid UTF-8 bytes + 100 KiB newline-free burst BEFORE listening event
  process.stdout.write(Buffer.from([0xff, 0xfe, 0xfd, 0x80]));
  process.stdout.write("X".repeat(100 * 1024) + "\n");
  process.stdout.write(JSON.stringify({ event: "listening", pid: process.pid, port }) + "\n");
  // And continue emitting after readiness to ensure stdout stays drained with zero EPIPE
  process.stdout.write(Buffer.from([0xc0, 0xaf, 0x0a]));
  process.stdout.write("Y".repeat(32 * 1024) + "\n");
});

const timer = setInterval(() => {
  if (existsSync(stopFlag)) {
    clearInterval(timer);
    process.stderr.write("FAKE_CORE_INTENTIONAL_EXIT_42\n");
    server.close(() => process.exit(42));
  }
}, 50);
"#;
    fs::write(&entry_path, fake_core_js).unwrap();

    let spec_json = serde_json::json!({
        "node": clean_canon(&node_exe),
        "moduleRoot": clean_canon(&tmp),
        "entry": clean_canon(&entry_path),
        "configPath": clean_canon(&cfg_path),
        "stateDir": clean_canon(&state_dir),
        "endpointFile": format!("{}\\endpoint.json", clean_canon(&tmp)),
        "userSid": sid,
        "nodeOptions": ["--max-old-space-size=128"],
        "readinessTimeoutMs": 10000
    });
    fs::write(&spec_path, serde_json::to_string_pretty(&spec_json).unwrap()).unwrap();

    // 1) Initial --check reports terminated (exit 3)
    let check0 = Command::new(&bin)
        .args(["launch", "--spec", &spec_path.to_string_lossy(), "--check"])
        .output()
        .expect("initial check failed");
    assert_eq!(check0.status.code(), Some(3));
    let check0_json: serde_json::Value = serde_json::from_slice(&check0.stdout).unwrap();
    assert_eq!(check0_json["status"], "terminated");

    // 2) Spawn --start in background; wait until endpoint.json exists & --check returns running
    let supervisor = Command::new(&bin)
        .args([
            "launch",
            "--spec",
            &spec_path.to_string_lossy(),
            "--start",
            "--diagnostic-log",
            &diag_log.to_string_lossy(),
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn launch --start failed");

    let deadline = Instant::now() + Duration::from_secs(10);
    let mut running_pid: Option<u64> = None;
    while Instant::now() < deadline {
        if ep_path.is_file() {
            let chk = Command::new(&bin)
                .args(["launch", "--spec", &spec_path.to_string_lossy(), "--check"])
                .output()
                .unwrap();
            if chk.status.success() {
                let v: serde_json::Value = serde_json::from_slice(&chk.stdout).unwrap();
                if v["status"] == "running" {
                    running_pid = v["pid"].as_u64();
                    break;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(running_pid.is_some(), "expected fake core to reach running state");

    // 3) Second concurrent --start MUST refuse duplicate spawn (started=false, status=running, exit=0)
    let dup = Command::new(&bin)
        .args([
            "launch",
            "--spec",
            &spec_path.to_string_lossy(),
            "--start",
            "--diagnostic-log",
            &diag_log.to_string_lossy(),
        ])
        .output()
        .expect("second --start failed");
    assert_eq!(dup.status.code(), Some(0));
    let dup_json: serde_json::Value = serde_json::from_slice(&dup.stdout).unwrap();
    assert_eq!(dup_json["status"], "running");
    assert_eq!(dup_json["started"], false);
    assert_eq!(dup_json["pid"].as_u64(), running_pid);

    // Wait until the first supervisor has actually observed readiness (`"started":true`) before
    // signalling fake-core exit; otherwise a fast `--check` + dup `--start` can close the port
    // during the supervisor's 50ms readiness poll and legitimately trigger `--readiness-abort`.
    let ready_deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < ready_deadline {
        if fs::read_to_string(&diag_log)
            .map(|text| text.contains("\"started\":true"))
            .unwrap_or(false)
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }

    // 4) Trigger fake core exit(42) -> supervisor propagates exit 42 & logs --child-exit with stderr_tail
    fs::write(&stop_flag, b"stop").unwrap();
    let sup_out = supervisor.wait_with_output().expect("wait supervisor");
    assert_eq!(sup_out.status.code(), Some(42));
    let log_text = fs::read_to_string(&diag_log).expect("read diagnostic log");
    assert!(log_text.contains("\"--child-exit\""), "diagnostic log missing --child-exit: {log_text}");
    assert!(log_text.contains("FAKE_CORE_INTENTIONAL_EXIT_42"), "diagnostic log missing stderr tail: {log_text}");

    let _ = fs::remove_dir_all(&tmp);
}
