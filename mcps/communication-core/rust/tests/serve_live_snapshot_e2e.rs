//! Real subprocess E2E & memory benchmark for Phase 2 `comm-core.exe serve` + `comm-core.exe facade`.
//! Spawns the actual compiled `comm-core` binary against an isolated `%TEMP%` copy of the
//! production 31-table `core.sqlite` snapshot (if present, else fresh 31-table DB), drives
//! real stdio JSON-RPC through `comm-core facade` -> HTTP `/mcp` -> `comm-core serve`,
//! exercises all core MCP tools with strict production schemas, measures live Private memory,
//! and verifies clean `shutdown` + `quick_check=ok`.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use comm_core::serve::store::CoreStore;
use serde_json::{json, Value};

const TOKEN: &str = "tok_live_subprocess_e2e_0123456789_abcd";

struct ChildGuard(Option<Child>);

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }
    fn as_mut(&mut self) -> &mut Child {
        self.0.as_mut().unwrap()
    }
    fn take(&mut self) -> Option<Child> {
        self.0.take()
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut c) = self.0.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

#[test]
fn real_subprocess_serve_and_facade_roundtrip_with_cold_snapshot_and_graceful_shutdown() {
    let bin = PathBuf::from(env!("CARGO_BIN_EXE_comm-core"));
    assert!(bin.is_file(), "comm-core binary missing at {}", bin.display());

    let root = std::env::temp_dir().join(format!(
        "comm-core-subproc-e2e-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let state_dir = root.join("actor-state");
    fs::create_dir_all(&state_dir).unwrap();

    // Optional cold snapshot path via env var (NEVER modify original!)
    let used_prod_snapshot = if let Ok(snap_env) = std::env::var("COMM_CORE_LIVE_SNAPSHOT_PATH") {
        let snap_path = PathBuf::from(snap_env);
        if snap_path.is_file() {
            fs::copy(&snap_path, state_dir.join("core.sqlite")).unwrap();
            true
        } else {
            false
        }
    } else {
        false
    };

    // Synthetic shared address book + deployment JSON
    let ab_path = root.join("shared-contacts.json");
    fs::write(
        &ab_path,
        serde_json::to_vec_pretty(&json!({
            "schema_version": 1,
            "machine_id": "development",
            "groups": [
                { "name": "本机维护对话", "description": "基础底座" },
                { "name": "MCP维护对话", "description": "MCP服务", "parent": "本机维护对话" }
            ],
            "entries": [
                {
                    "id": "shared-test-peer",
                    "alias": "测试搭档",
                    "group": "MCP维护对话",
                    "note": "E2E验证",
                    "entry_kind": "contact",
                    "target": {
                        "machine_id": "development",
                        "host": "antigravity",
                        "surface": "desktop",
                        "conversation_id": "12345678-1234-1234-1234-1234567890ab"
                    }
                }
            ],
            "machine_routes": []
        }))
        .unwrap(),
    )
    .unwrap();

    let dep_path = root.join("deployment.json");
    fs::write(
        &dep_path,
        serde_json::to_vec_pretty(&json!({
            "boards": {
                "enabled": true,
                "principalIds": ["authorized-antigravity-host"],
                "superAdminIdentities": [],
                "allowedUploadRoots": [],
                "peerMachineIds": []
            },
            "events": {
                "enabled": true,
                "principalIds": ["authorized-antigravity-host"],
                "allowedFileRoots": []
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let cfg_path = root.join("active-service.config.json");
    let ep_path = root.join("active-service.endpoint.json");
    let config_json = json!({
        "local_machine_id": "development",
        "address_book_file": ab_path,
        "multi_recipient_enabled": true,
        "adapter_mode": "mock",
        "host": "127.0.0.1",
        "port": 0,
        "delivery_timeout_ms": 5000,
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": TOKEN,
                "identity": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "*"
                },
                "caller_scope": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop"
                },
                "allowed_targets": [],
                "allowed_target_scopes": [
                    { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
                ],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [],
        "conversation_routes": [
            {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "adapter_id": "antigravity-ls",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            }
        ]
    });
    fs::write(&cfg_path, serde_json::to_vec_pretty(&config_json).unwrap()).unwrap();

    // 0) If an existing cold snapshot DB is present without its state runtime-lock,
    //    verify fail-closed startup rejection first, then write a valid prior `closed` lock.
    if used_prod_snapshot {
        let lockless = Command::new(&bin)
            .arg("serve")
            .arg("--config")
            .arg(&cfg_path)
            .arg("--state-dir")
            .arg(&state_dir)
            .arg("--endpoint-file")
            .arg(&ep_path)
            .arg("--deployment")
            .arg(&dep_path)
            .arg("--recover-terminated")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .expect("spawn lockless negative check");
        assert!(
            !lockless.status.success(),
            "comm-core serve MUST reject existing core.sqlite when state runtime-lock is missing"
        );
        let closed_rec = json!({
            "version": 1,
            "state": "closed",
            "pid": 999991,
            "owner_id": "prior-clean-stop",
            "started_at": "2026-12-08T00:00:00.000Z",
            "closed_at": "2026-12-08T00:01:00.000Z",
            "config_path": cfg_path.to_string_lossy(),
            "state_dir": state_dir.to_string_lossy(),
            "endpoint_file": ep_path.to_string_lossy(),
        });
        let state_lock = format!("{}.runtime-lock", state_dir.to_string_lossy());
        fs::write(&state_lock, serde_json::to_vec(&closed_rec).unwrap()).unwrap();
    }

    // 1) Spawn real `comm-core serve` subprocess
    let mut serve_guard = ChildGuard::new(
        Command::new(&bin)
            .arg("serve")
            .arg("--config")
            .arg(&cfg_path)
            .arg("--state-dir")
            .arg(&state_dir)
            .arg("--endpoint-file")
            .arg(&ep_path)
            .arg("--deployment")
            .arg(&dep_path)
            .arg("--recover-terminated")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn comm-core serve"),
    );

    let serve_pid = serve_guard.as_mut().id();
    let serve_stdout = serve_guard.as_mut().stdout.take().unwrap();
    let mut serve_reader = BufReader::new(serve_stdout);
    let mut banner_line = String::new();
    serve_reader
        .read_line(&mut banner_line)
        .expect("read listening banner from comm-core serve");
    let banner: Value = serde_json::from_str(banner_line.trim()).unwrap_or_else(|e| {
        panic!("invalid banner `{banner_line}`: {e}");
    });
    assert_eq!(banner["event"], "listening");
    let url = banner["url"].as_str().unwrap().to_string();
    assert!(url.starts_with("http://127.0.0.1:"));
    assert!(url.ends_with("/mcp"));

    // Verify endpoint record published cleanly
    let ep_rec: Value = serde_json::from_str(&fs::read_to_string(&ep_path).unwrap()).unwrap();
    assert_eq!(ep_rec["state"], "listening");
    assert_eq!(ep_rec["pid"], serve_pid);
    assert_eq!(ep_rec["url"], url);

    // 2) Write facade connection profile + registry pointing to our isolated serve endpoint_file
    let profile_path = root.join("connection.json");
    fs::write(
        &profile_path,
        serde_json::to_vec_pretty(&json!({
            "endpoint_file": ep_path,
            "identity": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "*"
            },
            "caller_scope": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop"
            },
            "token": TOKEN
        }))
        .unwrap(),
    )
    .unwrap();
    let registry_path = root.join("registry.json");
    fs::write(
        &registry_path,
        serde_json::to_vec_pretty(&json!({
            "version": 1,
            "connections": [{ "connection_file": profile_path }]
        }))
        .unwrap(),
    )
    .unwrap();

    let mut facade_guard = ChildGuard::new(
        Command::new(&bin)
            .arg("facade")
            .env("COMMUNICATION_CORE_FACADE_REGISTRY", &registry_path)
            .env("COMMUNICATION_CORE_FACADE_MULTI_RECIPIENT", "1")
            .env("COMMUNICATION_CORE_FACADE_CONTACTS", "1")
            .env("COMMUNICATION_CORE_FACADE_BOARD", "1")
            .env("COMMUNICATION_CORE_FACADE_EVENTS", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn comm-core facade"),
    );

    let mut f_in = facade_guard.as_mut().stdin.take().unwrap();
    let mut f_out = BufReader::new(facade_guard.as_mut().stdout.take().unwrap());

    let mut rpc = |msg: Value| -> Value {
        writeln!(f_in, "{}", msg).unwrap();
        f_in.flush().unwrap();
        let mut line = String::new();
        f_out.read_line(&mut line).unwrap();
        serde_json::from_str(line.trim()).unwrap_or_else(|e| {
            panic!("invalid facade response `{line}`: {e}");
        })
    };

    // Initialize + tools/list
    let init = rpc(json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": { "name": "e2e-test", "version": "1.0" }
        }
    }));
    assert!(init["result"]["capabilities"].is_object());

    let list = rpc(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }));
    assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 14);

    let caller_a = json!({
        "machine_id": "development",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "44444444-5555-6666-7777-888888888888"
    });
    let caller_b = json!({
        "machine_id": "development",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "12345678-1234-1234-1234-1234567890ab"
    });

    // A) Send message via contact alias -> strict facade -> serve -> SQLite -> mock dispatch
    let send = rpc(json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "communication_send_message",
            "arguments": {
                "caller": caller_a,
                "target": { "contact": "测试搭档" },
                "dedupe_key": "subproc-e2e-1",
                "text": "real subprocess rust facade -> rust serve roundtrip!"
            }
        }
    }));
    assert_ne!(send["result"]["isError"], true, "send failed: {send}");
    let msg_id = send["result"]["structuredContent"]["message"]["message_id"]
        .as_str()
        .unwrap()
        .to_string();
    let cursor = send["result"]["structuredContent"]["next_cursor"]
        .as_str()
        .unwrap()
        .to_string();

    // B) Wait using official schema field `wait_ms` & `limit`
    let waited = rpc(json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "tools/call",
        "params": {
            "name": "communication_wait",
            "arguments": {
                "caller": caller_a,
                "message_id": msg_id,
                "after_cursor": cursor,
                "until": "delivery",
                "wait_ms": 3000,
                "limit": 20
            }
        }
    }));
    assert_eq!(
        waited["result"]["structuredContent"]["matched"],
        true,
        "wait response: {waited}"
    );

    // C) Ack processing from caller_b
    let ack = rpc(json!({
        "jsonrpc": "2.0",
        "id": 5,
        "method": "tools/call",
        "params": {
            "name": "communication_ack_processing",
            "arguments": {
                "caller": caller_b,
                "message_id": msg_id,
                "processing": "done",
                "note": "strict facade E2E ok"
            }
        }
    }));
    assert_eq!(
        ack["result"]["structuredContent"]["message"]["processing"],
        "done",
        "ack response: {ack}"
    );

    // D) Contacts `get` expanding nested group + `rename` with official `contact` + `alias`
    let grp = rpc(json!({
        "jsonrpc": "2.0",
        "id": 6,
        "method": "tools/call",
        "params": {
            "name": "communication_contacts",
            "arguments": {
                "caller": caller_a,
                "action": "get",
                "contact": "本机维护对话"
            }
        }
    }));
    assert_eq!(
        grp["result"]["structuredContent"]["group"]["name"],
        "本机维护对话",
        "contacts get group: {grp}"
    );
    let renamed = rpc(json!({
        "jsonrpc": "2.0",
        "id": 7,
        "method": "tools/call",
        "params": {
            "name": "communication_contacts",
            "arguments": {
                "caller": caller_a,
                "action": "rename",
                "contact": "测试搭档",
                "alias": "我的测试搭档",
                "note": "改名验证"
            }
        }
    }));
    assert_eq!(
        renamed["result"]["structuredContent"]["entry"]["alias"],
        "我的测试搭档",
        "contacts rename: {renamed}"
    );

    // E) Board create + post + read using official `board: { board_id }` object
    let brd = rpc(json!({
        "jsonrpc": "2.0",
        "id": 8,
        "method": "tools/call",
        "params": {
            "name": "communication_board",
            "arguments": {
                "caller": caller_a,
                "action": "create",
                "title": "Strict Facade Board"
            }
        }
    }));
    let board_id = brd["result"]["structuredContent"]["board"]["board_id"]
        .as_str()
        .unwrap()
        .to_string();
    let post = rpc(json!({
        "jsonrpc": "2.0",
        "id": 9,
        "method": "tools/call",
        "params": {
            "name": "communication_board",
            "arguments": {
                "caller": caller_a,
                "action": "post",
                "board": { "board_id": board_id },
                "body": "strict schema post ok",
                "mentions": [{ "contact": "我的测试搭档" }]
            }
        }
    }));
    assert_eq!(post["result"]["structuredContent"]["post"]["seq"], 1, "board post: {post}");

    // F) Events subscribe + list(status="all") + emit + unsubscribe
    let sub = rpc(json!({
        "jsonrpc": "2.0",
        "id": 10,
        "method": "tools/call",
        "params": {
            "name": "communication_events",
            "arguments": {
                "caller": caller_a,
                "action": "subscribe",
                "alias": "e2e-hook",
                "provider": "local_event",
                "source": { "topic": "test.*" },
                "targets": [{ "contact": "我的测试搭档" }],
                "delivery_policy": "when_idle",
                "ttl_ms": null
            }
        }
    }));
    assert_eq!(sub["result"]["structuredContent"]["subscription"]["alias"], "e2e-hook", "events sub: {sub}");
    let ev_list = rpc(json!({
        "jsonrpc": "2.0",
        "id": 11,
        "method": "tools/call",
        "params": {
            "name": "communication_events",
            "arguments": {
                "caller": caller_a,
                "action": "list",
                "status": "all"
            }
        }
    }));
    assert!(
        !ev_list["result"]["structuredContent"]["subscriptions"]
            .as_array()
            .unwrap()
            .is_empty(),
        "events list: {ev_list}"
    );

    // G) List conversations default `scope="bindings"`
    let convs = rpc(json!({
        "jsonrpc": "2.0",
        "id": 12,
        "method": "tools/call",
        "params": {
            "name": "communication_list_conversations",
            "arguments": {
                "caller": caller_a,
                "scope": "bindings"
            }
        }
    }));
    assert_eq!(convs["result"]["structuredContent"]["scope"], "bindings", "list_convs: {convs}");

    // H) Negative test via REAL strict `comm-core facade`:
    //    Sending to a group alias returns structured `contact_group_not_direct_target`
    let bad_group_send = rpc(json!({
        "jsonrpc": "2.0",
        "id": 13,
        "method": "tools/call",
        "params": {
            "name": "communication_send_message",
            "arguments": {
                "caller": caller_a,
                "target": { "contact": "本机维护对话" },
                "text": "should fail cleanly"
            }
        }
    }));
    assert_eq!(
        bad_group_send["result"]["structuredContent"]["error"]["code"],
        "contact_group_not_direct_target",
        "bad_group_send: {bad_group_send}"
    );

    // H2) Allowlisted business error (`contact_not_found`) MUST be transformed by facade into
    //     graceful `isError: false` Markdown with `caller` echoed (zero red UI banner!)
    let bad_contact = rpc(json!({
        "jsonrpc": "2.0",
        "id": 14,
        "method": "tools/call",
        "params": {
            "name": "communication_contacts",
            "arguments": {
                "caller": caller_a,
                "action": "get",
                "contact": "non-existent-alias-99999"
            }
        }
    }));
    assert_eq!(
        bad_contact["result"].get("isError"),
        Some(&Value::Bool(false)),
        "facade must render allowlisted business error with isError=false: {bad_contact}"
    );
    assert_eq!(
        bad_contact["result"]["structuredContent"]["ok"],
        Value::Bool(false)
    );
    assert_eq!(
        bad_contact["result"]["structuredContent"]["error"]["code"],
        "contact_not_found"
    );
    let md_text = bad_contact["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or("");
    assert!(
        md_text.contains("**操作未完成**") && md_text.contains("contact_not_found"),
        "expected graceful Markdown error from facade, got: {md_text}"
    );
    assert!(bad_contact["result"]["structuredContent"]["caller"].is_object());
    assert!(bad_contact["result"]["structuredContent"].get("submitted_caller").is_none());

    // I) Negative test via REAL facade: board path traversal must fail cleanly with graceful `invalid_input`
    let bad_board = rpc(json!({
        "jsonrpc": "2.0",
        "id": 15,
        "method": "tools/call",
        "params": {
            "name": "communication_board",
            "arguments": {
                "caller": caller_a,
                "action": "read",
                "board": { "board_id": "../../../escape" }
            }
        }
    }));
    assert_eq!(
        bad_board["result"].get("isError"),
        Some(&Value::Bool(false)),
        "expected graceful isError=false for invalid_input: {bad_board}"
    );
    assert_eq!(
        bad_board["result"]["structuredContent"]["error"]["code"],
        "invalid_input",
        "expected invalid_input for traversal board_id: {bad_board}"
    );
    assert!(bad_board["result"]["structuredContent"]["caller"].is_object());
    assert!(bad_board["result"]["structuredContent"].get("submitted_caller").is_none());

    // Measure live Private / Working Set memory of `comm-core serve`
    #[cfg(windows)]
    {
        if let Ok(out) = Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                &format!(
                    "$p = Get-Process -Id {serve_pid} -ErrorAction SilentlyContinue; if ($p) {{ [Math]::Round($p.PrivateMemorySize64/1MB,2).ToString() + 'MB_priv/' + [Math]::Round($p.WorkingSet64/1MB,2).ToString() + 'MB_ws' }}"
                ),
            ])
            .output()
        {
            let mem = String::from_utf8_lossy(&out.stdout).trim().to_string();
            eprintln!(
                "[subproc-e2e] serve_pid={serve_pid} mem={mem} used_prod_snapshot={used_prod_snapshot} url={url}"
            );
        }
    }

    // 3) Close facade cleanly
    drop(f_in);
    if let Some(mut f) = facade_guard.take() {
        let _ = f.wait();
    }

    // 4) Send graceful "shutdown" to serve stdin and verify clean exit + closed lease + quick_check
    let mut serve = serve_guard.take().unwrap();
    if let Some(mut s_in) = serve.stdin.take() {
        let _ = writeln!(s_in, "shutdown");
        let _ = s_in.flush();
    }
    let start = Instant::now();
    let status = loop {
        if let Some(st) = serve.try_wait().unwrap() {
            break st;
        }
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "comm-core serve did not exit cleanly within 10s"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(status.success(), "comm-core serve exit status: {status}");

    let ep_closed: Value = serde_json::from_str(&fs::read_to_string(&ep_path).unwrap()).unwrap();
    assert_eq!(ep_closed["state"], "closed");
    assert!(ep_closed["closed_at"].is_string());

    // Final SQLite integrity check
    let check_store = CoreStore::open_readonly(&state_dir.join("core.sqlite")).unwrap();
    check_store.quick_check().unwrap();
    drop(check_store);

    let _ = fs::remove_dir_all(&root);
}
