//! End-to-end integration tests for Phase 2 M5 `CoreEngine` + `RunningMcpHttpServer` + `CoreStore`.
//! Exercises all core MCP tools over live HTTP JSON-RPC, graceful Markdown error formatting,
//! malformed UUID guards, lock-free `communication_wait` wakeup, nested address book groups,
//! board file uploads, event `when_idle` / anti-loop / `[EXTERNAL_EVENT]` delivery, and
//! production cold-snapshot compatibility.

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use comm_core::serve::config::{
    BoardsDeploymentConfig, DeploymentConfig, EventsDeploymentConfig, IdentityConfig,
    ServiceConfig,
};
use comm_core::serve::engine::{CoreEngine, EngineToolAdapter};
use comm_core::serve::http::RunningMcpHttpServer;
use comm_core::serve::store::CoreStore;
use http::{header, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use serde_json::{json, Value};

const TEST_TOKEN: &str = "test_token_m5_engine_e2e_0123456789";

async fn mcp_call(url: &str, method: &str, params: Value) -> Value {
    let client: Client<_, Full<Bytes>> = Client::builder(TokioExecutor::new())
        .pool_max_idle_per_host(0)
        .build_http();
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params,
    })
    .to_string();
    let req = Request::builder()
        .method(Method::POST)
        .uri(url)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, format!("Bearer {TEST_TOKEN}"))
        .header("x-communication-core-shared-facade", "1")
        .body(Full::new(Bytes::from(body)))
        .unwrap();
    let resp = client.request(req).await.unwrap();
    assert_eq!(resp.status(), 200);
    let raw = resp.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&raw).unwrap()
}

async fn call_tool(url: &str, name: &str, args: Value) -> Value {
    let resp = mcp_call(
        url,
        "tools/call",
        json!({ "name": name, "arguments": args }),
    )
    .await;
    resp["result"].clone()
}

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "comm-core-m5-e2e-{}-{}-{}",
        label,
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn exercises_full_14_tool_engine_over_http_with_graceful_errors_and_wait_wakeup() {
    let root = temp_dir("full");
    let state_dir = root.join("actor-state");
    let upload_root = root.join("uploads");
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&upload_root).unwrap();

    // Create sample upload file
    let sample_upload = upload_root.join("note.txt");
    fs::write(&sample_upload, b"hello phase2 board file").unwrap();

    // Shared address book with 2-level nested groups
    let ab_path = root.join("address-book.json");
    fs::write(
        &ab_path,
        serde_json::to_vec_pretty(&json!({
            "schema_version": 1,
            "machine_id": "development",
            "groups": [
                { "name": "本机维护对话", "description": "一级分组" },
                { "name": "MCP维护对话", "parent": "本机维护对话", "description": "二级子分组" }
            ],
            "entries": [
                {
                    "id": "codex-partner",
                    "alias": "测试Codex搭档",
                    "group": "本机维护对话",
                    "target": {
                        "machine_id": "development",
                        "host": "codex",
                        "surface": "desktop",
                        "conversation_id": "22222222-3333-4444-5555-666666666666"
                    }
                },
                {
                    "id": "sandbox-mcp",
                    "alias": "Sandbox维护",
                    "group": "MCP维护对话",
                    "target": {
                        "machine_id": "development",
                        "host": "antigravity",
                        "surface": "desktop",
                        "conversation_id": "11111111-2222-3333-4444-555555555555"
                    }
                }
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "address_book_file": ab_path.to_string_lossy(),
        "multi_recipient_enabled": true,
        "adapter_mode": "mock",
        "host": "127.0.0.1",
        "port": 0,
        "delivery_timeout_ms": 5000,
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": TEST_TOKEN,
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
                    { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                    { "machine_id": "development", "host": "codex", "surface": "desktop" }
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
            },
            {
                "machine_id": "development",
                "host": "codex",
                "surface": "desktop",
                "adapter_id": "codex-local-control",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            }
        ]
    }))
    .unwrap();

    let deployment = DeploymentConfig {
        boards: Some(BoardsDeploymentConfig {
            enabled: true,
            principal_ids: vec!["authorized-antigravity-host".to_string()],
            super_admin_identities: vec![IdentityConfig {
                machine_id: "development".to_string(),
                host: "antigravity".to_string(),
                surface: "desktop".to_string(),
                conversation_id: "33333333-4444-5555-6666-777777777777".to_string(),
            }],
            allowed_upload_roots: vec![upload_root.clone()],
            peer_machine_ids: vec![],
            file_bundle_peers: vec![],
            auto_notify_local_members: false,
            notify_interval_ms: 15_000,
        }),
        events: Some(EventsDeploymentConfig {
            enabled: true,
            principal_ids: vec!["authorized-antigravity-host".to_string()],
            allowed_file_roots: vec![upload_root.clone()],
        }),
        cloud_relay: None,
        text_relay: None,
        qq_offline_alert: None,
        antigravity_recovery: None,
    };

    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let creds = cfg.build_credentials().unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir.clone(), Some(deployment)).unwrap();
    let bg = engine.spawn_background_loops();
    let server = RunningMcpHttpServer::bind(0, creds, Arc::new(EngineToolAdapter(Arc::clone(&engine))))
        .await
        .unwrap();
    let url = server.url.clone();

    let caller_a = json!({
        "machine_id": "development",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "33333333-4444-5555-6666-777777777777"
    });
    let caller_b = json!({
        "machine_id": "development",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    });

    // 1) tools/list exposes all 15 unwrapped MCP tool definitions with valid `inputSchema`
    let list_res = mcp_call(&url, "tools/list", json!({})).await;
    let tools = list_res["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 15);
    assert!(tools.iter().any(|t| t["name"] == "communication_manage_pending"));
    for t in tools {
        assert!(t["name"].is_string(), "missing name: {t}");
        assert!(t["description"].is_string(), "missing description: {t}");
        assert!(t["inputSchema"].is_object(), "missing top-level inputSchema: {t}");
    }
    let send_def = tools
        .iter()
        .find(|t| t["name"] == "communication_send_message")
        .unwrap();
    assert!(
        send_def.pointer("/inputSchema/properties/targets").is_some(),
        "send_message must expose multi-recipient targets schema"
    );

    // 2) Upstream HTTP server returns `isError: true` + structured error on dev-v14 37-char typo UUID
    //    (so `comm-core facade` converts allowlisted codes into graceful `isError: false` Markdown)
    let bad_uuid = call_tool(
        &url,
        "communication_resolve_target",
        json!({
            "caller": caller_a,
            "host": "antigravity",
            "conversation_id": "33333333-4444-5555-6666-7777777777770"
        }),
    )
    .await;
    assert_eq!(bad_uuid.get("isError"), Some(&Value::Bool(true)));
    assert_eq!(bad_uuid["structuredContent"]["ok"], false);
    assert_eq!(bad_uuid["structuredContent"]["error"]["code"], "invalid_input");

    // 2b) Negative tests: unauthorized host list & snapshot MUST be rejected with `forbidden`!
    let deny_list = call_tool(
        &url,
        "communication_list_conversations",
        json!({ "caller": caller_a, "scope": "host", "host": "antigravity" }),
    )
    .await;
    assert_eq!(deny_list["structuredContent"]["error"]["code"], "forbidden");

    let deny_snap = call_tool(
        &url,
        "communication_read_recent_snapshot",
        json!({ "caller": caller_a, "target": caller_b, "last_rounds": 2 }),
    )
    .await;
    assert_eq!(deny_snap["structuredContent"]["error"]["code"], "forbidden");

    // 3) Address book: nested groups + personal rename of shared contact + group-as-target rejection
    let ab_root = call_tool(
        &url,
        "communication_contacts",
        json!({ "caller": caller_a, "action": "list" }),
    )
    .await;
    assert!(ab_root["structuredContent"]["caller"].is_object());
    assert!(ab_root["structuredContent"].get("submitted_caller").is_none());
    assert_eq!(ab_root["structuredContent"]["groups"][0]["name"], "本机维护对话");
    assert_eq!(ab_root["structuredContent"]["groups"][0]["entry_count"], 2);

    let ab_sub = call_tool(
        &url,
        "communication_contacts",
        json!({ "caller": caller_a, "action": "list", "group": "MCP维护对话" }),
    )
    .await;
    assert_eq!(ab_sub["structuredContent"]["entries"][0]["alias"], "Sandbox维护");

    let rename_shared = call_tool(
        &url,
        "communication_contacts",
        json!({
            "caller": caller_a,
            "action": "rename",
            "contact": "测试Codex搭档",
            "alias": "搭档小C"
        }),
    )
    .await;
    assert_eq!(rename_shared["structuredContent"]["entry"]["alias"], "搭档小C");

    // Sending to a group name must return `contact_group_not_direct_target`
    let group_send = call_tool(
        &url,
        "communication_send_message",
        json!({
            "caller": caller_a,
            "target": { "contact": "本机维护对话" },
            "text": "should fail"
        }),
    )
    .await;
    assert_eq!(group_send.get("isError"), Some(&Value::Bool(true)));
    assert_eq!(
        group_send["structuredContent"]["error"]["code"],
        "contact_group_not_direct_target"
    );

    // 4) Send message -> background dispatcher accepts -> lock-free `wait(until="processing")` wakes on ack!
    let send_res = call_tool(
        &url,
        "communication_send_message",
        json!({
            "caller": caller_a,
            "target": caller_b,
            "dedupe_key": "e2e-msg-1",
            "reply_required": true,
            "text": "hello native rust serve"
        }),
    )
    .await;
    let msg_id = send_res["structuredContent"]["message"]["message_id"]
        .as_str()
        .unwrap()
        .to_string();
    let cursor0 = send_res["structuredContent"]["next_cursor"]
        .as_str()
        .unwrap()
        .to_string();

    // Wait for mock delivery acceptance
    let wait_del = call_tool(
        &url,
        "communication_wait",
        json!({
            "caller": caller_a,
            "message_id": msg_id,
            "after_cursor": cursor0,
            "until": "delivery",
            "timeout_ms": 3000
        }),
    )
    .await;
    assert_eq!(wait_del["structuredContent"]["matched"], true);
    let cursor1 = wait_del["structuredContent"]["next_cursor"]
        .as_str()
        .unwrap()
        .to_string();

    // Spawn waiter for processing=done, then ack concurrently
    let url_wait = url.clone();
    let caller_a_wait = caller_a.clone();
    let msg_id_wait = msg_id.clone();
    let waiter = tokio::spawn(async move {
        call_tool(
            &url_wait,
            "communication_wait",
            json!({
                "caller": caller_a_wait,
                "message_id": msg_id_wait,
                "after_cursor": cursor1,
                "until": "processing",
                "timeout_ms": 5000
            }),
        )
        .await
    });

    tokio::time::sleep(Duration::from_millis(80)).await;
    let ack_res = call_tool(
        &url,
        "communication_ack_processing",
        json!({
            "caller": caller_b,
            "message_id": msg_id,
            "processing": "done",
            "note": "verified in e2e"
        }),
    )
    .await;
    assert_eq!(ack_res["structuredContent"]["message"]["processing"], "done");

    let waited = waiter.await.unwrap();
    assert_eq!(waited["structuredContent"]["matched"], true);
    assert_eq!(waited["structuredContent"]["matched_by"], "processing");

    // 5) Multi-recipient batch send (`targets: [...]`) with multibyte Chinese >96-byte dedupe_key (UTF-8 panic regression!)
    let batch_res = call_tool(
        &url,
        "communication_send_message",
        json!({
            "caller": caller_a,
            "targets": [
                caller_b,
                { "contact": "搭档小C" }
            ],
            "dedupe_key": "a中文去重键超九十六字节测试中文去重键超九十六字节测试中文去重键超九十六字节测试",
            "text": "broadcast test"
        }),
    )
    .await;
    assert_eq!(batch_res["structuredContent"]["recipient_count"], 2);

    // 6) Board lifecycle + security negative tests: path traversal & non-member unauthorized read!
    let traversal = call_tool(
        &url,
        "communication_board",
        json!({
            "caller": caller_a,
            "action": "post",
            "board": { "board_id": "../../../escaped-pwn" },
            "body": "should not touch disk",
            "files": [{ "path": sample_upload.to_string_lossy() }]
        }),
    )
    .await;
    assert_eq!(traversal["structuredContent"]["error"]["code"], "invalid_input");
    assert!(!root.join("escaped-pwn").exists());

    let b_create = call_tool(
        &url,
        "communication_board",
        json!({ "caller": caller_a, "action": "create", "title": "Rust 合池测试板" }),
    )
    .await;
    let board_id = b_create["structuredContent"]["board"]["board_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Non-member caller_b must be blocked from reading private board
    let non_member_read = call_tool(
        &url,
        "communication_board",
        json!({
            "caller": caller_b,
            "action": "read",
            "board": { "board_id": board_id }
        }),
    )
    .await;
    assert_eq!(non_member_read["structuredContent"]["error"]["code"], "forbidden");

    let b_list = call_tool(
        &url,
        "communication_board",
        json!({ "caller": caller_a, "action": "list" }),
    )
    .await;
    assert!(b_list["structuredContent"]["boards"].is_array());

    let b_post = call_tool(
        &url,
        "communication_board",
        json!({
            "caller": caller_a,
            "action": "post",
            "board_id": board_id,
            "body": "首帖实测",
            "files": [{ "path": sample_upload.to_string_lossy() }]
        }),
    )
    .await;
    assert_eq!(b_post["structuredContent"]["post"]["seq"], 1);
    assert_eq!(b_post["structuredContent"]["post"]["files"].as_array().unwrap().len(), 1);

    // Reject path outside allowed_upload_roots
    let bad_upload = call_tool(
        &url,
        "communication_board",
        json!({
            "caller": caller_a,
            "action": "post",
            "board_id": board_id,
            "body": "escape attempt",
            "files": [{ "path": ab_path.to_string_lossy() }]
        }),
    )
    .await;
    assert_eq!(bad_upload["structuredContent"]["error"]["code"], "forbidden");

    let b_dissolve = call_tool(
        &url,
        "communication_board",
        json!({ "caller": caller_a, "action": "dissolve", "board_id": board_id }),
    )
    .await;
    assert_eq!(b_dissolve["structuredContent"]["board"]["status"], "archived");

    let b_restore = call_tool(
        &url,
        "communication_board",
        json!({ "caller": caller_a, "action": "restore", "board_id": board_id }),
    )
    .await;
    assert_eq!(b_restore["structuredContent"]["board"]["status"], "active");

    // 7) Universal Events: subscribe `when_idle` (ttl_ms must be null!), emit local_event, verify anti-loop hop >= 4
    let sub_res = call_tool(
        &url,
        "communication_events",
        json!({
            "caller": caller_a,
            "action": "subscribe",
            "alias": "部署完成钩子",
            "provider": "local_event",
            "source": { "topic": "deploy.*" },
            "match": { "topic": "deploy.*" },
            "targets": [caller_b],
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .await;
    assert!(sub_res["structuredContent"]["subscription"]["ttl_ms"].is_null());

    // Confirm virtual `我的事件订阅` appears in contacts root list
    let ab_with_ev = call_tool(
        &url,
        "communication_contacts",
        json!({ "caller": caller_a, "action": "list" }),
    )
    .await;
    let groups = ab_with_ev["structuredContent"]["groups"].as_array().unwrap();
    assert!(groups.iter().any(|g| g["name"] == "我的事件订阅"));

    let emit_res = call_tool(
        &url,
        "communication_events",
        json!({
            "caller": caller_a,
            "action": "emit",
            "topic": "deploy.done",
            "title": "Rust 编译通过",
            "summary": "所有测试全绿"
        }),
    )
    .await;
    assert_eq!(emit_res["structuredContent"]["matched_subscriptions"], 1);

    let loop_block = call_tool(
        &url,
        "communication_events",
        json!({
            "caller": caller_a,
            "action": "emit",
            "topic": "deploy.done",
            "title": "循环事件",
            "hop_count": 4
        }),
    )
    .await;
    assert_eq!(loop_block["structuredContent"]["error"]["code"], "event_loop_detected");

    // 8) Channel binding bind -> list -> remove
    let cb_bind = call_tool(
        &url,
        "communication_manage_channel_binding",
        json!({
            "caller": caller_a,
            "action": "bind",
            "channel": "qq",
            "component": "napcat",
            "window_type": "private",
            "window_id": "123456"
        }),
    )
    .await;
    let wk = cb_bind["structuredContent"]["window_key"].as_str().unwrap().to_string();
    let cb_rm = call_tool(
        &url,
        "communication_manage_channel_binding",
        json!({
            "caller": caller_a,
            "action": "remove",
            "window_key": wk,
            "expected_generation": 1
        }),
    )
    .await;
    assert_eq!(cb_rm["structuredContent"]["removed"], true);

    // Graceful shutdown + SQLite quick_check
    engine.shutdown.cancel();
    server.close();
    for h in bg {
        let _ = h.await;
    }
    engine.lock_store().quick_check().unwrap();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn codex_proxy_busy_and_pre_send_rejection_never_become_accepted() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    // Spin up a real local mock Codex Proxy returning distinct negative outcomes per request
    let mock_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_handle = tokio::spawn(async move {
        for idx in 0..4 {
            let Ok((mut sock, _)) = mock_listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]);
            let req_body = req_text
                .split_once("\r\n\r\n")
                .map(|(_, b)| b)
                .unwrap_or("{}");
            let req_json: Value = serde_json::from_str(req_body).unwrap_or_else(|_| json!({}));
            // Strict Codex Proxy wire contract: agent `origin` MUST NOT carry extra `channel`/`source_ref` keys!
            let origin_obj = req_json["origin"].as_object().expect("missing origin object");
            assert_eq!(origin_obj.get("kind").and_then(Value::as_str), Some("agent"));
            assert!(
                !origin_obj.contains_key("channel") && !origin_obj.contains_key("source_ref"),
                "Codex agent origin must not contain extra channel/source_ref keys: {origin_obj:?}"
            );
            let did = req_json["delivery_id"].as_str().unwrap_or("");
            let mid = req_json["message_id"].as_str().unwrap_or("");
            let tid = req_json["target"]["conversation_id"].as_str().unwrap_or("");
            let gen = req_json["binding_generation"].as_i64().unwrap_or(1);
            let req_target = req_json["target"].clone();
            let req_origin = req_json["origin"].clone();
            let req_vis = req_json["message_visibility"].as_str().unwrap_or("hidden");

            let body = match idx {
                // 1) ok=true, outcome=busy, request_sent=false -> MUST stay busy/prepared (NOT accepted)
                0 => json!({
                    "ok": true,
                    "delivery": {
                        "delivery_id": did,
                        "message_id": mid,
                        "binding_generation": gen,
                        "target": req_target,
                        "origin": req_origin,
                        "message_visibility": req_vis,
                        "thread_id": tid,
                        "outcome": "busy",
                        "request_sent": false,
                        "reason": "turn_active"
                    }
                })
                .to_string(),
                // 2) ok=true, outcome=failed_before_send, request_sent=false -> MUST fail cleanly
                1 => json!({
                    "ok": true,
                    "delivery": {
                        "delivery_id": did,
                        "message_id": mid,
                        "binding_generation": gen,
                        "target": req_target,
                        "origin": req_origin,
                        "message_visibility": req_vis,
                        "thread_id": tid,
                        "outcome": "failed_before_send",
                        "request_sent": false,
                        "reason": "thread_closed"
                    }
                })
                .to_string(),
                // 3) ok=false -> MUST be unknown
                2 => r#"{"ok":false,"error":{"code":"internal"}}"#.to_string(),
                // 4) Negative test (P0-4): outcome=accepted & request_sent=true WITHOUT echoing delivery_id/message_id/thread_id -> MUST be unknown!
                _ => r#"{"ok":true,"delivery":{"outcome":"accepted","request_sent":true}}"#.to_string(),
            };
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(reply.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });

    let root = temp_dir("codex-neg");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let conn_file = root.join("codex-conn.json");
    fs::write(
        &conn_file,
        json!({
            "base_url": format!("http://{mock_addr}"),
            "token": "mock-codex-token-1234567890",
        })
        .to_string(),
    )
    .unwrap();

    let cfg_json = json!({
        "local_machine_id": "development",
        "host": "127.0.0.1",
        "port": 0,
        "delivery_timeout_ms": 5000,
        "adapters": [
            {
                "id": "codex-local",
                "kind": "codex_proxy",
                "connection_file": conn_file.to_string_lossy(),
            }
        ],
        "principals": [
            {
                "id": "p-ag",
                "token": "tok-codex-neg-test-1234567890",
                "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                "allowed_targets": ["t-codex"],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [
            {
                "machine_id": "development",
                "host": "codex",
                "surface": "desktop",
                "conversation_id": "019a0000-0000-7000-8000-000000000001",
                "binding_id": "t-codex",
                "binding_generation": 1,
                "adapter_id": "codex-local",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            }
        ]
    });
    let cfg: ServiceConfig = serde_json::from_value(cfg_json).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir.clone(), None).unwrap();

    let principal = engine.config.principals[0].clone();
    let caller = comm_core::serve::store::StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };
    let target = json!({
        "machine_id": "development",
        "host": "codex",
        "surface": "desktop",
        "conversation_id": "019a0000-0000-7000-8000-000000000001"
    });

    // 1) Busy -> must stay prepared + enter exponential backoff (NEVER accepted!)
    let r1 = comm_core::serve::engine::messaging::handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": target, "dedupe_key": "neg-busy", "text": "busy check" }),
    )
    .await
    .unwrap();
    let m1 = r1["message"]["message_id"].as_str().unwrap().to_string();
    let d1 = r1["delivery"]["delivery_id"].as_str().unwrap().to_string();
    comm_core::serve::engine::messaging::dispatch_pending_once(&engine).await;
    let st1 = engine.lock_store().get_message(&m1).unwrap().unwrap();
    assert_ne!(st1["delivery_status"], "accepted", "busy must never be accepted: {st1}");
    assert_eq!(st1["delivery_status"], "prepared");
    assert!(engine.is_delivery_in_backoff(&d1), "busy delivery must enter backoff");

    // 2) failed_before_send -> must transition to failed_before_send (NOT accepted)
    let r2 = comm_core::serve::engine::messaging::handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": target, "dedupe_key": "neg-fbs", "text": "fbs check" }),
    )
    .await
    .unwrap();
    let m2 = r2["message"]["message_id"].as_str().unwrap().to_string();
    comm_core::serve::engine::messaging::dispatch_pending_once(&engine).await;
    let st2 = engine.lock_store().get_message(&m2).unwrap().unwrap();
    assert_eq!(st2["delivery_status"], "failed_before_send", "expected failed_before_send: {st2}");

    // 3) ok=false -> must transition to unknown (NOT accepted)
    let r3 = comm_core::serve::engine::messaging::handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": target, "dedupe_key": "neg-not-ok", "text": "not-ok check" }),
    )
    .await
    .unwrap();
    let m3 = r3["message"]["message_id"].as_str().unwrap().to_string();
    comm_core::serve::engine::messaging::dispatch_pending_once(&engine).await;
    let st3 = engine.lock_store().get_message(&m3).unwrap().unwrap();
    assert_eq!(st3["delivery_status"], "unknown", "ok=false must become unknown: {st3}");

    // 4) outcome=accepted WITHOUT echoed delivery_id/message_id/thread_id -> MUST become unknown (zero false-green!)
    let r4 = comm_core::serve::engine::messaging::handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": target, "dedupe_key": "neg-missing-ids", "text": "missing ids check" }),
    )
    .await
    .unwrap();
    let m4 = r4["message"]["message_id"].as_str().unwrap().to_string();
    comm_core::serve::engine::messaging::dispatch_pending_once(&engine).await;
    let st4 = engine.lock_store().get_message(&m4).unwrap().unwrap();
    assert_eq!(
        st4["delivery_status"], "unknown",
        "accepted receipt missing echoed IDs must become unknown: {st4}"
    );

    let _ = mock_handle.await;
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cron_half_hour_and_external_event_origin_envelope_match_node_contract() {
    // 1) Verify `*/30 * * * *` at 2026-12-08T22:10:46+08:00 schedules strictly for 22:30:00+08:00 (NOT immediately!)
    let t_2210 = chrono::DateTime::parse_from_rfc3339("2026-12-08T22:10:46+08:00")
        .unwrap()
        .timestamp_millis();
    let t_2230 = chrono::DateTime::parse_from_rfc3339("2026-12-08T22:30:00+08:00")
        .unwrap()
        .timestamp_millis();
    let next_ms = comm_core::serve::engine::events::compute_next_cron_time_ms("*/30 * * * *", t_2210, 480)
        .unwrap();
    assert_eq!(next_ms, t_2230, "*/30 cron must advance to next half-hour slot");

    // 2) Verify external event delivery uses system:event-notifier + external_event/event_hub + lowercase provider
    let root = temp_dir("evt-envelope");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "adapter_mode": "mock",
        "host": "127.0.0.1",
        "port": 0,
        "delivery_timeout_ms": 5000,
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-evt-env-test-1234567890",
            "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
            "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
            "allowed_targets": [],
            "allowed_target_scopes": [{ "machine_id": "development", "host": "antigravity", "surface": "desktop" }],
            "origin_kinds": ["agent_message"]
        }],
        "targets": [],
        "conversation_routes": [{
            "machine_id": "development",
            "host": "antigravity",
            "surface": "desktop",
            "adapter_id": "antigravity-ls",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }]
    }))
    .unwrap();
    let deployment = DeploymentConfig {
        boards: None,
        events: Some(EventsDeploymentConfig {
            enabled: true,
            principal_ids: vec!["authorized-antigravity-host".to_string()],
            allowed_file_roots: vec![],
        }),
        cloud_relay: None,
        text_relay: None,
        qq_offline_alert: None,
        antigravity_recovery: None,
    };
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir, Some(deployment)).unwrap();
    let principal = engine.config.principals[0].clone();
    let caller = comm_core::serve::store::StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };
    let sub_out = comm_core::serve::engine::events::handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "巡检钩子",
            "provider": "local_event",
            "source": { "topic": "patrol.*" },
            "targets": [caller],
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap();
    let sub_id = sub_out["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();

    comm_core::serve::engine::events::handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "emit",
            "topic": "patrol.ping",
            "title": "半点巡检",
            "summary": "核对外部事件封装"
        }),
    )
    .unwrap();
    comm_core::serve::engine::events::tick_events_once(&engine).await;

    // Inspect staged message directly in SQLite: MUST have event/system caller, external_event/event_hub origin,
    // null expires_at for when_idle, and lowercase `provider=local_event` (NEVER `LocalEvent` or `agent_message`)!
    let store = engine.lock_store();
    let tkey = comm_core::serve::store::identity_key(&caller).unwrap();
    let dels = store
        .list_deliveries_for_targets(&[tkey.as_str()], None, 10, None)
        .unwrap();
    assert_eq!(dels.len(), 1);
    let msg_id = dels[0]["message_id"].as_str().unwrap();
    let msg = store.get_message(msg_id).unwrap().unwrap();
    assert_eq!(msg["principal_id"], "system:event-notifier");
    assert_eq!(msg["envelope"]["caller"]["host"], "event");
    assert_eq!(msg["envelope"]["caller"]["surface"], "system");
    assert_eq!(msg["envelope"]["caller"]["conversation_id"], sub_id);
    assert_eq!(msg["envelope"]["origin"]["kind"], "external_event");
    assert_eq!(msg["envelope"]["origin"]["channel"], "event_hub");
    assert!(msg["envelope"]["origin"]["source_ref"].as_str().unwrap().starts_with(&format!("{sub_id}:")));
    assert!(msg["envelope"]["expires_at"].is_null(), "when_idle event must keep null expires_at");
    let body_text = msg["envelope"]["text"].as_str().unwrap();
    assert!(
        body_text.starts_with(&format!("[EXTERNAL_EVENT provider=local_event sub={sub_id} topic=patrol.ping]")),
        "expected lowercase provider header, got: {body_text}"
    );
    drop(store);

    // 3) Verify `once` timer firing is NOT starved by premature `Paused` status (R5-A P0 regression!)
    let past_at = (chrono::Utc::now() - chrono::Duration::seconds(5))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let once_sub = comm_core::serve::engine::events::handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "一次性提醒",
            "provider": "timer",
            "source": { "kind": "once", "at": past_at, "title": "准点一次性事件", "summary": "不能被Paused吞掉" },
            "targets": [caller],
            "delivery_policy": "next_model_boundary",
            "coalesce_ms": 0
        }),
    )
    .unwrap();
    let once_id = once_sub["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();
    comm_core::serve::engine::events::tick_events_once(&engine).await;
    let store2 = engine.lock_store();
    let dels2 = store2
        .list_deliveries_for_targets(&[tkey.as_str()], None, 10, None)
        .unwrap();
    assert_eq!(dels2.len(), 2, "once timer must actually deliver instead of starving in Paused state");
    let once_msg_found = dels2.iter().any(|d| {
        let mid = d["message_id"].as_str().unwrap();
        let m = store2.get_message(mid).unwrap().unwrap();
        m["envelope"]["text"]
            .as_str()
            .unwrap_or("")
            .starts_with(&format!("[EXTERNAL_EVENT provider=timer sub={once_id} topic=timer.fired]"))
    });
    assert!(once_msg_found, "expected lowercase provider=timer delivery for once subscription");
    drop(store2);

    // 4) Verify paired `{ caller, target }` snapshot authorization rejects wrong caller and allows exact caller (R5-B P0-7!)
    let snap_principal = comm_core::serve::config::PrincipalConfig {
        id: "relay-peer:training:snapshot".to_string(),
        token: String::new(),
        identity: IdentityConfig {
            machine_id: "training".to_string(),
            host: "antigravity".to_string(),
            surface: "desktop".to_string(),
            conversation_id: "*".to_string(),
        },
        caller_scope: None,
        address_book_identity_bound: false,
        allowed_targets: Vec::new(),
        allowed_target_scopes: Vec::new(),
        origin_kinds: vec!["agent_message".to_string()],
        allowed_channel_reads: Vec::new(),
        allowed_channel_downloads: Vec::new(),
        allowed_host_lists: Vec::new(),
        allowed_host_snapshots: vec![comm_core::serve::config::HostSnapshotScopeConfig {
            machine_id: "development".to_string(),
            host: "antigravity".to_string(),
            surface: "desktop".to_string(),
            conversation_id: Some("11111111-1111-4111-8111-111111111111".to_string()),
            caller: Some(IdentityConfig {
                machine_id: "training".to_string(),
                host: "antigravity".to_string(),
                surface: "desktop".to_string(),
                conversation_id: "22222222-2222-4222-8222-222222222222".to_string(),
            }),
        }],
        channel_component: None,
    };
    let wrong_remote_caller = comm_core::serve::store::StoreIdentity {
        machine_id: "training".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "99999999-9999-4999-8999-999999999999".to_string(),
    };
    let right_remote_caller = comm_core::serve::store::StoreIdentity {
        machine_id: "training".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "22222222-2222-4222-8222-222222222222".to_string(),
    };
    let snap_args = json!({ "target": caller, "last_rounds": 1 });
    let wrong_res = comm_core::serve::engine::status::handle_read_recent_snapshot(
        &engine,
        &snap_principal,
        &wrong_remote_caller,
        &snap_args,
    )
    .await;
    assert_eq!(wrong_res.unwrap_err().code, "forbidden", "wrong remote caller must be blocked");
    let right_res = comm_core::serve::engine::status::handle_read_recent_snapshot(
        &engine,
        &snap_principal,
        &right_remote_caller,
        &snap_args,
    )
    .await;
    assert!(comm_core::serve::engine::auth::principal_allows_host_snapshot(
        &snap_principal,
        &right_remote_caller,
        &caller,
    ));
    let unavailable = right_res.expect_err("no live Antigravity reader was installed in this fixture");
    assert_eq!(unavailable.code, "host_snapshot_unavailable");
    assert_eq!(unavailable.reason_code.as_deref(), Some("antigravity_host_offline"));

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cross_machine_in_reply_to_bidirectional_wire_parity() {
    use comm_core::serve::config::{
        DeploymentConfig, ScopeConfig, ServiceConfig,
    };
    use comm_core::serve::engine::errors::EngineError;
    use comm_core::serve::engine::inbound_relay::ingest_relay_inbound_event;
    use comm_core::serve::engine::{CoreEngine, RelayBridge, RelayPeerInboundPolicy};
    use comm_core::serve::relay::{RelayInboundEvent, RelaySendRequest, RelaySendResult};
    use comm_core::serve::store::{identity_key, CoreStore, RelayAckRoute, StoreIdentity, WaitFor};
    use futures_util::future::BoxFuture;
    use std::sync::{Arc, Mutex};

    struct CaptureBridge {
        sent: Mutex<Vec<RelaySendRequest>>,
    }
    impl RelayBridge for CaptureBridge {
        fn send_frame(
            &self,
            req: RelaySendRequest,
        ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>> {
            let mut g = self.sent.lock().unwrap();
            let idx = g.len() + 1;
            g.push(req);
            let rid = format!("crly_local_sent_{idx}");
            Box::pin(async move {
                Ok(RelaySendResult {
                    relay_id: rid,
                    transport_mode: "cloud".to_string(),
                    node_id: Some("node-test".to_string()),
                    bundle_id: None,
                })
            })
        }
        fn query_remote_status(
            &self,
            _: &str,
            _: &StoreIdentity,
        ) -> BoxFuture<'static, Result<Value, EngineError>> {
            Box::pin(async { Err(EngineError::new("unsupported", "mock")) })
        }
        fn query_remote_list(
            &self,
            _: &str,
            _: &str,
            _: &str,
            _: usize,
            _: Option<&str>,
            _: Option<&str>,
        ) -> BoxFuture<'static, Result<Value, EngineError>> {
            Box::pin(async { Err(EngineError::new("unsupported", "mock")) })
        }
        fn query_remote_snapshot(
            &self,
            _: &str,
            _: &StoreIdentity,
            _: &StoreIdentity,
            _: usize,
        ) -> BoxFuture<'static, Result<Value, EngineError>> {
            Box::pin(async { Err(EngineError::new("unsupported", "mock")) })
        }
    }

    let root = temp_dir("cross-reply");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let db_path = state_dir.join("core.sqlite");
    let store = CoreStore::open(&db_path).unwrap();

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "adapter_mode": "mock",
        "host": "127.0.0.1",
        "port": 0,
        "delivery_timeout_ms": 5000,
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-cross-reply-1234567890",
            "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
            "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
            "allowed_targets": [],
            "allowed_target_scopes": [
                { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                { "machine_id": "training", "host": "antigravity", "surface": "desktop" }
            ],
            "origin_kinds": ["agent_message"]
        }],
        "targets": [],
        "conversation_routes": [{
            "machine_id": "development",
            "host": "antigravity",
            "surface": "desktop",
            "adapter_id": "antigravity-ls",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }]
    }))
    .unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir, Some(DeploymentConfig::default())).unwrap();
    let principal = engine.config.principals[0].clone();
    let bridge = Arc::new(CaptureBridge {
        sent: Mutex::new(Vec::new()),
    });
    engine.attach_relay_bridge(Arc::clone(&bridge) as Arc<dyn RelayBridge>);

    let mut policies = std::collections::HashMap::new();
    policies.insert(
        "training".to_string(),
        RelayPeerInboundPolicy {
            allow_status: true,
            allow_directory: true,
            inbound_scopes: vec![ScopeConfig {
                machine_id: "development".to_string(),
                host: "antigravity".to_string(),
                surface: "desktop".to_string(),
            }],
            inbound_targets: Vec::new(),
            status_targets: Vec::new(),
            status_hosts: Vec::new(),
            directory_scopes: None,
            snapshot_scopes: None,
        },
    );
    engine.set_relay_peer_policies(policies);

    let local_conv = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "aaaa1111-1111-4111-8111-111111111111".to_string(),
    };
    let remote_conv = StoreIdentity {
        machine_id: "training".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "bbbb2222-2222-4222-8222-222222222222".to_string(),
    };
    let local_key = identity_key(&local_conv).unwrap();
    let remote_key = identity_key(&remote_conv).unwrap();

    // 1) Seed an inbound message from `training` bound in `relay_inbound_map`
    let inbound_local_id = "cccc3333-3333-4333-8333-333333333333";
    {
        let mut st = engine.lock_store();
        let now = "2026-12-08T15:00:00.000Z";
        st.stage_message(
            &json!({
                "message_id": inbound_local_id,
                "source_key": remote_key,
                "target_key": local_key,
                "dedupe_key": "seed-in-1",
                "payload_hash": "a".repeat(64),
                "principal_id": "relay-peer:training:message",
                "relay_inbound": true,
                "envelope": {
                    "caller": remote_conv,
                    "origin": { "kind": "agent_message", "channel": "remote_relay", "source_ref": "crly_remote_origin_123" },
                    "target": local_conv,
                    "dedupe_key": "seed-in-1",
                    "text": "from training",
                    "attachment_refs": [],
                    "delivery_policy": "next_model_boundary",
                    "reply_required": true,
                    "expires_at": "2026-12-09T15:00:00.000Z",
                    "in_reply_to": null,
                    "origin_receipt_binding": null,
                },
                "created_at": now,
                "delivery_status": "accepted",
            }),
            &json!({
                "delivery_id": "del-seed-in-1",
                "message_id": inbound_local_id,
                "target_key": local_key,
                "target_snapshot": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": local_conv.conversation_id,
                    "binding_id": "b-seed",
                    "binding_generation": 1,
                    "adapter_id": "antigravity-ls",
                    "evidence": "test",
                    "capabilities": { "next_model_boundary": true, "when_idle": true }
                },
                "status": "accepted",
                "attempt_count": 1,
                "created_at": now,
                "updated_at": now,
            }),
        )
        .unwrap();
        st.bind_relay_inbound(&RelayAckRoute {
            local_message_id: inbound_local_id.to_string(),
            origin_relay_id: "crly_remote_origin_123".to_string(),
            origin_message_id: "remote-orig-msg-456".to_string(),
            from_machine: "training".to_string(),
            reply_relay_key: "qq-members-training-v1".to_string(),
            reply_group_id: "9000000001".to_string(),
            reply_route_generation: 1,
            target_key: local_key.clone(),
        })
        .unwrap();
    }

    // 2) Outbound cross-machine reply with `in_reply_to = inbound_local_id`
    let send_res = comm_core::serve::engine::messaging::handle_send_message(
        &engine,
        &principal,
        &local_conv,
        &json!({
            "target": remote_conv,
            "text": "Phase 2 reply",
            "in_reply_to": inbound_local_id,
            "dedupe_key": "test-cross-reply-ok",
        }),
    )
    .await
    .unwrap();
    let out_msg_id = send_res["message"]["message_id"].as_str().unwrap().to_string();

    // Run one delivery pump cycle
    comm_core::serve::engine::messaging::dispatch_pending_once(&engine).await;
    let sent_req = {
        let g = bridge.sent.lock().unwrap();
        assert_eq!(g.len(), 1, "expected 1 cross-machine frame sent");
        g[0].clone()
    };
    assert_eq!(
        sent_req.in_reply_to.as_deref(),
        Some("crly_remote_origin_123"),
        "wire in_reply_to MUST carry origin_relay_id, not local UUID"
    );
    assert_eq!(
        sent_req.meta["reply_origin_message_id"],
        "remote-orig-msg-456",
        "meta.reply_origin_message_id MUST carry remote origin_message_id"
    );
    assert_eq!(
        sent_req.meta["origin_members"][0]["message_id"], out_msg_id,
        "origin_members[0].message_id must match outbound message_id"
    );

    // 3) Outbound cross-machine reply with unknown `in_reply_to` MUST fail before staging (`reply_not_found`)
    let bad_send = comm_core::serve::engine::messaging::handle_send_message(
        &engine,
        &principal,
        &local_conv,
        &json!({
            "target": remote_conv,
            "text": "bad reply",
            "in_reply_to": "nonexistent-local-id",
            "dedupe_key": "test-cross-reply-bad",
        }),
    )
    .await;
    assert_eq!(bad_send.unwrap_err().code, "reply_not_found");
    assert_eq!(bridge.sent.lock().unwrap().len(), 1, "bad in_reply_to must NOT send relay frame");

    // 4) Inbound cross-machine reply from `training` referencing our outbound `out_msg_id` + `crly_local_sent_1`
    let inbound_reply_ev = RelayInboundEvent {
        seq: 10,
        relay_id: "crly_remote_reply_999".to_string(),
        from_machine: "training".to_string(),
        transport_mode: "cloud".to_string(),
        op: "message".to_string(),
        frame: json!({
            "source": format!("antigravity/desktop/{}", remote_conv.conversation_id),
            "recipients": [format!("antigravity/desktop/{}", local_conv.conversation_id)],
            "in_reply_to": "crly_local_sent_1",
            "body": "训练机回信收到成品！",
            "meta": {
                "request_id": "req_remote_reply_999",
                "reply_origin_message_id": out_msg_id,
                "delivery_policy": "next_model_boundary",
                "origin_members": [{
                    "endpoint": format!("antigravity/desktop/{}", local_conv.conversation_id),
                    "message_id": "remote-reply-mid-999",
                    "visibility": "hidden",
                }],
            },
        }),
        attachments: Vec::new(),
        received_at: "2026-12-08T15:05:00.000Z".to_string(),
    };
    assert!(ingest_relay_inbound_event(&engine, inbound_reply_ev).await);
    let page = engine
        .lock_store()
        .message_event_page(&out_msg_id, None, WaitFor::Any, 50)
        .unwrap();
    let reply_ev = page.events.iter().find(|e| e.kind == "reply");
    assert!(reply_ev.is_some(), "original outbound message must record a `reply` event");
    let local_reply_mid = reply_ev.unwrap().data["message_id"].as_str().unwrap();
    let local_reply_msg = engine.lock_store().get_message(local_reply_mid).unwrap().unwrap();
    assert_eq!(
        local_reply_msg["envelope"]["in_reply_to"], out_msg_id,
        "inbound cross-machine reply must map envelope.in_reply_to to local original message_id"
    );

    // 5) Remote rejection `delivery_ack` must preserve remote error.message verbatim
    let rej_ack_ev = RelayInboundEvent {
        seq: 11,
        relay_id: "ack_rej_test".to_string(),
        from_machine: "training".to_string(),
        transport_mode: "cloud".to_string(),
        op: "delivery_ack".to_string(),
        frame: json!({
            "source": "core/system/training",
            "recipients": ["core/system/dispatcher"],
            "meta": {
                "ok": false,
                "request_id": sent_req.meta["request_id"],
                "error": {
                    "code": "forbidden",
                    "message": "跨机引用回复未通过可信对端授权校验",
                },
            },
        }),
        attachments: Vec::new(),
        received_at: "2026-12-08T15:06:00.000Z".to_string(),
    };
    assert!(ingest_relay_inbound_event(&engine, rej_ack_ev).await);
    let out_del = engine.lock_store().get_delivery_for_message(&out_msg_id).unwrap().unwrap();
    assert_eq!(out_del["status"], "failed_before_send");
    assert_eq!(out_del["error"]["message"], "跨机引用回复未通过可信对端授权校验");

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn super_admin_lists_all_boards_with_membership_flags_while_normal_agent_stays_isolated() {
    use comm_core::serve::config::{
        BoardsDeploymentConfig, DeploymentConfig, IdentityConfig, ServiceConfig,
    };
    use comm_core::serve::engine::boards::handle_board_tool;
    use comm_core::serve::engine::CoreEngine;
    use comm_core::serve::store::{CoreStore, StoreIdentity};

    let root = temp_dir("board-super-list");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let db_path = state_dir.join("core.sqlite");
    let store = CoreStore::open(&db_path).unwrap();

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "adapter_mode": "mock",
        "host": "127.0.0.1",
        "port": 0,
        "delivery_timeout_ms": 5000,
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-ag-1234567890",
                "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                "allowed_targets": [],
                "allowed_target_scopes": [{ "machine_id": "development", "host": "antigravity", "surface": "desktop" }],
                "origin_kinds": ["agent_message"]
            },
            {
                "id": "authorized-catlink-owner",
                "token": "tok-catlink-owner-1234567890",
                "identity": { "machine_id": "development", "host": "catlink", "surface": "bridge", "conversation_id": "owner-catlink" },
                "allowed_targets": [],
                "allowed_target_scopes": [],
                "origin_kinds": ["human_message"]
            }
        ],
        "targets": [],
        "conversation_routes": []
    }))
    .unwrap();

    let deployment = DeploymentConfig {
        boards: Some(BoardsDeploymentConfig {
            enabled: true,
            principal_ids: vec![
                "authorized-antigravity-host".to_string(),
                "authorized-catlink-owner".to_string(),
            ],
            super_admin_identities: vec![IdentityConfig {
                machine_id: "development".to_string(),
                host: "catlink".to_string(),
                surface: "bridge".to_string(),
                conversation_id: "owner-catlink".to_string(),
            }],
            allowed_upload_roots: vec![],
            peer_machine_ids: vec![],
            file_bundle_peers: vec![],
            auto_notify_local_members: false,
            notify_interval_ms: 15_000,
        }),
        events: None,
        cloud_relay: None,
        text_relay: None,
        qq_offline_alert: None,
        antigravity_recovery: None,
    };

    let engine = CoreEngine::build(store, cfg, state_dir, Some(deployment)).unwrap();
    let ag_principal = engine.config.principals[0].clone();
    let owner_principal = engine.config.principals[1].clone();

    let agent_a = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };
    let agent_b = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "22222222-2222-4222-8222-222222222222".to_string(),
    };
    let owner = StoreIdentity {
        machine_id: "development".to_string(),
        host: "catlink".to_string(),
        surface: "bridge".to_string(),
        conversation_id: "owner-catlink".to_string(),
    };

    // Agent A creates Board 1 (invites owner), Agent B creates Board 2 (owner NOT invited)
    let b1 = handle_board_tool(
        &engine,
        &ag_principal,
        &agent_a,
        &json!({ "action": "create", "title": "公开协作板", "members": [owner] }),
    )
    .unwrap();
    let b1_id = b1["board"]["board_id"].as_str().unwrap().to_string();

    let b2 = handle_board_tool(
        &engine,
        &ag_principal,
        &agent_b,
        &json!({ "action": "create", "title": "巡查协同板" }),
    )
    .unwrap();
    let b2_id = b2["board"]["board_id"].as_str().unwrap().to_string();
    handle_board_tool(
        &engine,
        &ag_principal,
        &agent_b,
        &json!({ "action": "post", "board_id": b2_id, "body": "巡查首帖" }),
    )
    .unwrap();

    // 1) Normal agent A MUST ONLY see Board 1 (isolation intact!)
    let list_a = handle_board_tool(&engine, &ag_principal, &agent_a, &json!({ "action": "list" }))
        .unwrap();
    assert_eq!(list_a["total"], 1);
    assert_eq!(list_a["boards"][0]["board_id"], b1_id);
    assert_eq!(list_a["boards"][0]["is_member"], true);
    assert_eq!(list_a["boards"][0]["member_count"], 2);

    // 2) Super-admin owner-catlink MUST see BOTH boards with accurate `is_member` & `member_count`
    let list_owner =
        handle_board_tool(&engine, &owner_principal, &owner, &json!({ "action": "list" })).unwrap();
    assert_eq!(list_owner["total"], 2);
    let boards_arr = list_owner["boards"].as_array().unwrap();
    let item1 = boards_arr.iter().find(|b| b["board_id"] == b1_id).unwrap();
    let item2 = boards_arr.iter().find(|b| b["board_id"] == b2_id).unwrap();
    assert_eq!(item1["is_member"], true);
    assert_eq!(item1["member_count"], 2);
    assert_eq!(item1["subscription_state"], "active");
    assert_eq!(item2["is_member"], false);
    assert_eq!(item2["member_count"], 1);
    assert!(item2["subscription_state"].is_null());
    assert_eq!(item2["unread_count"], 0);

    // 3) Super-admin can read unjoined Board 2 WITHOUT auto-joining
    let read_b2 = handle_board_tool(
        &engine,
        &owner_principal,
        &owner,
        &json!({ "action": "read", "board": { "board_id": b2_id } }),
    )
    .unwrap();
    assert_eq!(read_b2["posts"].as_array().unwrap().len(), 1);
    let list_after_read =
        handle_board_tool(&engine, &owner_principal, &owner, &json!({ "action": "list" })).unwrap();
    let item2_after_read = list_after_read["boards"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["board_id"] == b2_id)
        .unwrap();
    assert_eq!(item2_after_read["is_member"], false, "read must NOT auto-subscribe super-admin");
    assert_eq!(item2_after_read["member_count"], 1);

    // 4) Super-admin one-click subscribe joins Board 2 -> `is_member=true`, `member_count=2`
    handle_board_tool(
        &engine,
        &owner_principal,
        &owner,
        &json!({ "action": "subscribe", "board": { "board_id": b2_id } }),
    )
    .unwrap();
    let list_after_sub =
        handle_board_tool(&engine, &owner_principal, &owner, &json!({ "action": "list" })).unwrap();
    let item2_after_sub = list_after_sub["boards"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["board_id"] == b2_id)
        .unwrap();
    assert_eq!(item2_after_sub["is_member"], true);
    assert_eq!(item2_after_sub["member_count"], 2);
    assert_eq!(item2_after_sub["subscription_state"], "active");

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn catlink_slow_receipt_timeout_reconciles_from_unknown_to_accepted() {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use comm_core::serve::config::ServiceConfig;
    use comm_core::serve::engine::messaging::{
        dispatch_pending_once, handle_send_message, reconcile_unknown_catlink_deliveries_once,
    };
    use comm_core::serve::engine::CoreEngine;
    use comm_core::serve::store::{CoreStore, StoreIdentity};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let receipts: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let get_hits = Arc::new(AtomicUsize::new(0));
    let expected_token = "catlink-e2e-secret-token-0123456789abcdef";

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bridge_addr = listener.local_addr().unwrap();
    let receipts_srv = Arc::clone(&receipts);
    let get_hits_srv = Arc::clone(&get_hits);

    let mock_server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let receipts_c = Arc::clone(&receipts_srv);
            let get_hits_c = Arc::clone(&get_hits_srv);
            tokio::spawn(async move {
                let mut buf = [0u8; 16384];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let first_line = raw.lines().next().unwrap_or("");
                let mut parts = first_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");
                assert!(
                    raw.contains(&format!("authorization: Bearer {expected_token}"))
                        || raw.contains(&format!("Authorization: Bearer {expected_token}")),
                    "missing bearer token in CatLink request: {first_line}"
                );

                if method == "POST" && path == "/internal/owner-outbound" {
                    let body_str = raw.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("{}");
                    let req_json: Value = serde_json::from_str(body_str).unwrap_or_else(|_| json!({}));
                    let msg_id = req_json["message_id"].as_str().unwrap_or("").to_string();
                    let del_id = req_json["delivery_id"].as_str().unwrap_or("").to_string();
                    let text = req_json["text"].as_str().unwrap_or("").to_string();

                    // Simulate Bridge taking 550ms (> 250ms client timeout) so core marks delivery `unknown`
                    tokio::time::sleep(Duration::from_millis(550)).await;
                    if text.contains("RECONCILE_OK") {
                        receipts_c.lock().unwrap().insert(
                            del_id.clone(),
                            json!({
                                "status": "accepted",
                                "message_id": msg_id,
                                "delivery_id": del_id,
                                "receipt_id": format!("rcpt_{del_id}"),
                                "persisted_at": "2026-12-08T19:01:49.865Z",
                            }),
                        );
                    } else if text.contains("TAMPERED_MSG") {
                        receipts_c.lock().unwrap().insert(
                            del_id.clone(),
                            json!({
                                "status": "accepted",
                                "message_id": "00000000-0000-0000-0000-000000000000",
                                "delivery_id": del_id,
                                "receipt_id": format!("rcpt_bad_{del_id}"),
                                "persisted_at": "2026-12-08T19:01:49.865Z",
                            }),
                        );
                    }
                    // Client already timed out; write response ignoring broken pipe
                    let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
                    let _ = sock.write_all(resp.as_bytes()).await;
                    return;
                }

                if method == "GET" {
                    if let Some(del_id) = path.strip_prefix("/internal/owner-outbound/") {
                        get_hits_c.fetch_add(1, Ordering::SeqCst);
                        let maybe = receipts_c.lock().unwrap().get(del_id).cloned();
                        let resp = match maybe {
                            Some(val) => {
                                let body = val.to_string();
                                format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                    body.len(),
                                    body
                                )
                            }
                            None => "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 19\r\nConnection: close\r\n\r\n{\"error\":\"missing\"}".to_string(),
                        };
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                }
            });
        }
    });

    let root = temp_dir("catlink-reconcile");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 250,
        "adapters": [
            {
                "id": "napcat-owner-private",
                "kind": "napcat_owner",
                "base_url": "http://127.0.0.1:14588/napcat/mcp",
                "route_key": "owner-private",
                "conversation_id": "core-test"
            }
        ],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-ag-catlink-reconcile-0123456789",
                "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                "allowed_targets": ["owner-private"],
                "allowed_target_scopes": [],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [
            {
                "machine_id": "development",
                "host": "qq",
                "surface": "private",
                "conversation_id": "owner-private",
                "binding_id": "owner-private",
                "binding_generation": 1,
                "adapter_id": "napcat-owner-private",
                "capabilities": { "next_model_boundary": true, "when_idle": false }
            }
        ],
        "conversation_routes": [],
        "catlink_outbound": {
            "base_url": format!("http://127.0.0.1:{}", bridge_addr.port()),
            "bearer_token": expected_token,
            "timeout_ms": 250,
            "routes": [
                { "binding_id": "owner-private", "mode": "catlink_primary" }
            ]
        }
    }))
    .unwrap();

    let engine = CoreEngine::build(store, cfg, state_dir, None).unwrap();
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "33333333-3333-4333-8333-333333333333".to_string(),
    };

    // Enqueue 3 messages to owner-private: (1) slow-then-persisted OK, (2) genuinely missing 404, (3) tampered message_id
    let send_one = |dedupe: &str, text: &str| {
        let eng = Arc::clone(&engine);
        let p = principal.clone();
        let c = caller.clone();
        let d = dedupe.to_string();
        let t = text.to_string();
        async move {
            let res = handle_send_message(
                &eng,
                &p,
                &c,
                &json!({
                    "target": {
                        "machine_id": "development",
                        "host": "qq",
                        "surface": "private",
                        "conversation_id": "owner-private",
                        "binding_id": "owner-private",
                        "binding_generation": 1
                    },
                    "dedupe_key": d,
                    "text": t,
                    "reply_required": false
                }),
            )
            .await
            .unwrap();
            (
                res["message"]["message_id"].as_str().unwrap().to_string(),
                res["delivery"]["delivery_id"].as_str().unwrap().to_string(),
            )
        }
    };

    let (msg_ok, del_ok) = send_one("cl-reconcile-ok", "RECONCILE_OK test payload").await;
    let (msg_404, del_404) = send_one("cl-reconcile-404", "MISSING_404 test payload").await;
    let (msg_bad, del_bad) = send_one("cl-reconcile-bad", "TAMPERED_MSG test payload").await;

    // Initial dispatch hits 250ms timeout -> all 3 MUST be marked `unknown` with `catlink_receipt_unconfirmed`
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        for (mid, did) in [(&msg_ok, &del_ok), (&msg_404, &del_404), (&msg_bad, &del_bad)] {
            let d = store.get_delivery(did).unwrap().unwrap();
            let m = store.get_message(mid).unwrap().unwrap();
            assert_eq!(d["status"], "unknown");
            assert_eq!(m["delivery_status"], "unknown");
            assert_eq!(d["error"]["code"], "catlink_receipt_unconfirmed");
        }
    }

    // Wait for mock Bridge's delayed persistence (550ms total) to finish writing receipts
    tokio::time::sleep(Duration::from_millis(650)).await;

    // First reconciliation pass: ONLY `del_ok` has a valid verified receipt -> MUST promote exactly 1!
    let promoted = reconcile_unknown_catlink_deliveries_once(&engine).await;
    assert_eq!(promoted, 1);
    assert_eq!(get_hits.load(Ordering::SeqCst), 3);

    {
        let store = engine.lock_store();
        let d_ok = store.get_delivery(&del_ok).unwrap().unwrap();
        let m_ok = store.get_message(&msg_ok).unwrap().unwrap();
        assert_eq!(d_ok["status"], "accepted");
        assert_eq!(m_ok["delivery_status"], "accepted");
        assert!(d_ok["error"].is_null(), "error must be cleared on promotion: {d_ok}");
        assert_eq!(d_ok["evidence"]["evidence"]["operation"], "query");
        assert_eq!(
            d_ok["evidence"]["evidence"]["native_receipt"]["receipt_id"],
            format!("rcpt_{del_ok}")
        );

        // Negative cases MUST remain honestly `unknown`
        let d_404 = store.get_delivery(&del_404).unwrap().unwrap();
        assert_eq!(d_404["status"], "unknown");
        assert_eq!(d_404["error"]["code"], "catlink_receipt_unconfirmed");

        let d_bad = store.get_delivery(&del_bad).unwrap().unwrap();
        assert_eq!(d_bad["status"], "unknown");
        assert_eq!(d_bad["error"]["code"], "catlink_receipt_unconfirmed");
    }

    // Immediate second reconciliation pass MUST respect backoff (zero extra HTTP GETs!)
    let promoted2 = reconcile_unknown_catlink_deliveries_once(&engine).await;
    assert_eq!(promoted2, 0);
    assert_eq!(get_hits.load(Ordering::SeqCst), 3, "backoff must suppress immediate re-query");

    mock_server.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn catlink_bridge_restart_connect_refused_retries_and_delivers_after_recovery() {
    use std::sync::{Arc, Mutex};

    use comm_core::serve::config::ServiceConfig;
    use comm_core::serve::engine::messaging::{dispatch_pending_once, handle_send_message};
    use comm_core::serve::engine::CoreEngine;
    use comm_core::serve::store::{CoreStore, StoreIdentity};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn read_full_http_request(
        sock: &mut tokio::net::TcpStream,
    ) -> Result<(String, Vec<u8>), String> {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = sock
                .read(&mut tmp)
                .await
                .map_err(|e| format!("read headers failed: {e}"))?;
            if n == 0 {
                return Err("unexpected EOF before complete HTTP headers".to_string());
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            if buf.len() > 65_536 {
                return Err("HTTP headers exceeded 64 KiB".to_string());
            }
        };
        let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
        let content_len = header_str
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                if k.trim().eq_ignore_ascii_case("content-length") {
                    v.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_len {
            let n = sock
                .read(&mut tmp)
                .await
                .map_err(|e| format!("read body failed: {e}"))?;
            if n == 0 {
                return Err("unexpected EOF before complete HTTP body".to_string());
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        Ok((header_str, buf[header_end..header_end + content_len].to_vec()))
    }

    // 1) Reserve an unused loopback port and drop it to simulate CatLink Bridge being down during upgrade restart.
    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bridge_port = probe.local_addr().unwrap().port();
    drop(probe);

    let expected_token = "catlink-restart-e2e-token-0123456789abcdef";
    let root = temp_dir("catlink-restart-retry");
    let state_dir = root.join("state");
    let legacy_att_dir = root.join("qq-outgoing");
    let shared_att_dir = root.join("owner-outgoing");
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&legacy_att_dir).unwrap();
    fs::create_dir_all(&shared_att_dir).unwrap();
    let shared_att_file = shared_att_dir.join("probe-shared.txt");
    fs::write(&shared_att_file, b"catlink-shared-root-payload").unwrap();

    // Test path-variant deduplication (forward slashes + trailing slash + whitespace)
    let legacy_variant_slash = format!("{}/", legacy_att_dir.to_string_lossy().replace('\\', "/"));

    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 500,
        "adapters": [
            {
                "id": "napcat-owner-private",
                "kind": "napcat_owner",
                "base_url": "http://127.0.0.1:14588/napcat/mcp",
                "route_key": "owner-private",
                "conversation_id": "core-test",
                "allowed_attachment_roots": [format!("  {}  ", legacy_att_dir.to_string_lossy())]
            }
        ],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-ag-catlink-restart-0123456789",
                "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                "allowed_targets": ["owner-private"],
                "allowed_target_scopes": [],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [
            {
                "machine_id": "development",
                "host": "qq",
                "surface": "private",
                "conversation_id": "owner-private",
                "binding_id": "owner-private",
                "binding_generation": 1,
                "adapter_id": "napcat-owner-private",
                "capabilities": { "next_model_boundary": true, "when_idle": false }
            }
        ],
        "conversation_routes": [],
        "catlink_outbound": {
            "base_url": format!("http://127.0.0.1:{bridge_port}"),
            "bearer_token": expected_token,
            "timeout_ms": 500,
            "allowed_attachment_roots": [
                legacy_variant_slash,
                shared_att_dir.to_string_lossy().to_string(),
                ""
            ],
            "routes": [
                { "binding_id": "owner-private", "mode": "catlink_primary" }
            ]
        }
    }))
    .unwrap();

    let engine = CoreEngine::build(store, cfg, state_dir, None).unwrap();

    // Verify optional `catlink_outbound.allowed_attachment_roots` merged & deduplicated across slash variants
    let merged_roots = engine
        .catlink_attachment_roots
        .get("catlink-owner:owner-private")
        .expect("catlink attachment roots present");
    assert_eq!(
        merged_roots.len(),
        2,
        "must preserve trimmed legacy root and deduplicate slash/trailing variants: {merged_roots:?}"
    );

    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "44444444-4444-4444-8444-444444444444".to_string(),
    };

    let send_one = |dedupe: &str, text: &str, atts: Vec<String>| {
        let eng = Arc::clone(&engine);
        let p = principal.clone();
        let c = caller.clone();
        let d = dedupe.to_string();
        let t = text.to_string();
        async move {
            let res = handle_send_message(
                &eng,
                &p,
                &c,
                &json!({
                    "target": {
                        "machine_id": "development",
                        "host": "qq",
                        "surface": "private",
                        "conversation_id": "owner-private",
                        "binding_id": "owner-private",
                        "binding_generation": 1
                    },
                    "dedupe_key": d,
                    "text": t,
                    "attachment_refs": atts,
                    "reply_required": false
                }),
            )
            .await
            .unwrap();
            (
                res["message"]["message_id"].as_str().unwrap().to_string(),
                res["delivery"]["delivery_id"].as_str().unwrap().to_string(),
            )
        }
    };

    let (msg1, del1) = send_one("cl-restart-1", "first message during bridge restart", vec![]).await;
    tokio::time::sleep(Duration::from_millis(15)).await;
    let (msg2, del2) = send_one(
        "cl-restart-2",
        "second message with shared-root attachment",
        vec![shared_att_file.to_string_lossy().to_string()],
    )
    .await;

    // 2) Dispatch while bridge port is down: MUST stay `prepared` (NOT `unknown`!), record `catlink_bridge_unavailable`,
    //    and apply shared target-level backoff so msg2 is NOT hammered in the same pass!
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d1 = store.get_delivery(&del1).unwrap().unwrap();
        let m1 = store.get_message(&msg1).unwrap().unwrap();
        assert_eq!(d1["status"], "prepared", "connect refused must NOT become terminal unknown: {d1}");
        assert_eq!(m1["delivery_status"], "prepared");
        assert_eq!(d1["attempt_count"], 1);
        assert_eq!(d1["error"]["code"], "catlink_bridge_unavailable");
        assert_eq!(d1["evidence"]["evidence"]["request_sent"], false);
        assert!(d1["evidence"]["retry_after_ms"].as_u64().unwrap_or(0) >= 2_000);

        let d2 = store.get_delivery(&del2).unwrap().unwrap();
        assert_eq!(d2["status"], "prepared");
        assert_eq!(d2["attempt_count"], 0, "shared target backoff must protect queued msg2 from storming");
    }

    // Immediate second pass while in backoff MUST NOT increase attempts
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        assert_eq!(store.get_delivery(&del1).unwrap().unwrap()["attempt_count"], 1);
        assert_eq!(store.get_delivery(&del2).unwrap().unwrap()["attempt_count"], 0);
    }

    // 3) Bring mock CatLink Bridge back up on the exact same port!
    let received_payloads: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let server_errors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let listener = TcpListener::bind(("127.0.0.1", bridge_port)).await.unwrap();
    let recv_srv = Arc::clone(&received_payloads);
    let errs_srv = Arc::clone(&server_errors);
    let token_srv = expected_token.to_string();

    let mock_server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let recv_c = Arc::clone(&recv_srv);
            let errs_c = Arc::clone(&errs_srv);
            let tok_c = token_srv.clone();
            tokio::spawn(async move {
                let (headers, body) = match read_full_http_request(&mut sock).await {
                    Ok(pair) => pair,
                    Err(e) => {
                        errs_c.lock().unwrap().push(e);
                        return;
                    }
                };
                let hdr_low = headers.to_ascii_lowercase();
                if !headers.starts_with("POST /internal/owner-outbound HTTP/1.1\r\n") {
                    errs_c.lock().unwrap().push(format!("unexpected request line: {headers}"));
                }
                if !hdr_low.contains(&format!("authorization: bearer {}\r\n", tok_c.to_ascii_lowercase())) {
                    errs_c.lock().unwrap().push("missing or wrong bearer token".to_string());
                }
                let req_json: Value = match serde_json::from_slice(&body) {
                    Ok(v) => v,
                    Err(e) => {
                        errs_c.lock().unwrap().push(format!("invalid POST JSON body: {e}"));
                        return;
                    }
                };
                let mid = req_json["message_id"].as_str().unwrap_or("").to_string();
                let did = req_json["delivery_id"].as_str().unwrap_or("").to_string();
                if mid.is_empty() || did.is_empty() {
                    errs_c.lock().unwrap().push(format!("missing message_id/delivery_id in body: {req_json}"));
                    return;
                }
                recv_c.lock().unwrap().push(req_json);

                let resp_body = json!({
                    "status": "accepted",
                    "message_id": mid,
                    "delivery_id": did,
                    "receipt_id": format!("rcpt_recovered_{did}"),
                    "persisted_at": "2026-12-12T00:12:00.000Z"
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                if let Err(e) = sock.write_all(resp.as_bytes()).await {
                    errs_c.lock().unwrap().push(format!("write response failed: {e}"));
                }
            });
        }
    });

    // 4) Run the REAL background dispatcher loop and verify automatic backoff-expiry redelivery of BOTH messages in order!
    let bg_handles = engine.spawn_background_loops();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let both_accepted = {
            let store = engine.lock_store();
            let s1 = store.get_delivery(&del1).unwrap().unwrap()["status"].as_str().unwrap_or("").to_string();
            let s2 = store.get_delivery(&del2).unwrap().unwrap()["status"].as_str().unwrap_or("").to_string();
            s1 == "accepted" && s2 == "accepted"
        };
        if both_accepted {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for background dispatcher to redeliver queued CatLink messages after bridge recovery; server_errors={:?}",
            *server_errors.lock().unwrap()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    assert!(
        server_errors.lock().unwrap().is_empty(),
        "mock bridge reported protocol/parse errors: {:?}",
        *server_errors.lock().unwrap()
    );

    {
        let store = engine.lock_store();
        for (mid, did) in [(&msg1, &del1), (&msg2, &del2)] {
            let d = store.get_delivery(did).unwrap().unwrap();
            let m = store.get_message(mid).unwrap().unwrap();
            assert_eq!(d["status"], "accepted");
            assert_eq!(m["delivery_status"], "accepted");
            assert!(d["error"].is_null(), "error must be cleared after recovery: {d}");
            assert_eq!(
                d["evidence"]["evidence"]["native_receipt"]["receipt_id"],
                format!("rcpt_recovered_{did}")
            );
        }
    }

    let payloads = received_payloads.lock().unwrap();
    let received_order: Vec<String> = payloads
        .iter()
        .filter_map(|p| p["delivery_id"].as_str().map(str::to_string))
        .collect();
    assert_eq!(
        received_order,
        vec![del1.clone(), del2.clone()],
        "recovered bridge MUST receive both messages exactly once in original FIFO order"
    );
    let msg2_atts = payloads[1]["attachments"].as_array().expect("msg2 attachments array");
    assert_eq!(msg2_atts.len(), 1, "shared-root attachment must be staged and sent on recovery");
    assert_eq!(msg2_atts[0]["name"], "probe-shared.txt");
    assert_eq!(msg2_atts[0]["bytes"], 27);
    assert!(msg2_atts[0]["sha256"].as_str().map(|s| s.len() == 64).unwrap_or(false));
    drop(payloads);

    engine.shutdown.cancel();
    for h in bg_handles {
        let _ = h.await;
    }
    mock_server.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn codex_proxy_restart_connect_refused_retries_and_hot_reloads_on_recovery() {
    use std::sync::{Arc, Mutex};

    use comm_core::serve::config::ServiceConfig;
    use comm_core::serve::engine::messaging::{dispatch_pending_once, handle_send_message};
    use comm_core::serve::engine::CoreEngine;
    use comm_core::serve::store::{CoreStore, StoreIdentity};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn read_full_http_request(
        sock: &mut tokio::net::TcpStream,
    ) -> Result<(String, Vec<u8>), String> {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = sock
                .read(&mut tmp)
                .await
                .map_err(|e| format!("read headers failed: {e}"))?;
            if n == 0 {
                return Err("unexpected EOF before complete HTTP headers".to_string());
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            if buf.len() > 65_536 {
                return Err("HTTP headers exceeded 64 KiB".to_string());
            }
        };
        let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
        let content_len = header_str
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                if k.trim().eq_ignore_ascii_case("content-length") {
                    v.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_len {
            let n = sock
                .read(&mut tmp)
                .await
                .map_err(|e| format!("read body failed: {e}"))?;
            if n == 0 {
                return Err("unexpected EOF before complete HTTP body".to_string());
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        Ok((header_str, buf[header_end..header_end + content_len].to_vec()))
    }

    // 1) Reserve an unused loopback port and drop it to simulate local control proxy restart outage window.
    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port_v1 = probe.local_addr().unwrap().port();
    drop(probe);

    let token_v1 = "mock-codex-restart-token-v1-0123456789";
    let root = temp_dir("codex-restart-retry");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let conn_file = root.join("codex-conn.json");
    fs::write(
        &conn_file,
        json!({
            "base_url": format!("http://127.0.0.1:{proxy_port_v1}"),
            "token": token_v1,
        })
        .to_string(),
    )
    .unwrap();

    let codex_thread_id = "019a0000-0000-7000-8000-000000000077";
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "host": "127.0.0.1",
        "port": 0,
        "delivery_timeout_ms": 500,
        "adapters": [
            {
                "id": "codex-local",
                "kind": "codex_proxy",
                "connection_file": conn_file.to_string_lossy(),
            }
        ],
        "principals": [
            {
                "id": "p-ag",
                "token": "tok-codex-restart-e2e-1234567890",
                "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                "allowed_targets": ["t-codex"],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [
            {
                "machine_id": "development",
                "host": "codex",
                "surface": "desktop",
                "conversation_id": codex_thread_id,
                "binding_id": "t-codex",
                "binding_generation": 1,
                "adapter_id": "codex-local",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            }
        ]
    }))
    .unwrap();

    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir.clone(), None).unwrap();
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "55555555-5555-4555-8555-555555555555".to_string(),
    };
    let target = json!({
        "machine_id": "development",
        "host": "codex",
        "surface": "desktop",
        "conversation_id": codex_thread_id
    });

    let send_one = |dedupe: &str, text: &str, policy: &str| {
        let eng = Arc::clone(&engine);
        let p = principal.clone();
        let c = caller.clone();
        let tgt = target.clone();
        let d = dedupe.to_string();
        let t = text.to_string();
        let pol = policy.to_string();
        async move {
            let mut payload = json!({
                "target": tgt,
                "dedupe_key": d,
                "text": t,
                "delivery_policy": pol,
                "reply_required": false
            });
            if pol == "when_idle" {
                payload["when_idle_mode"] = json!("sequential");
            }
            let res = handle_send_message(&eng, &p, &c, &payload).await.unwrap();
            (
                res["message"]["message_id"].as_str().unwrap().to_string(),
                res["delivery"]["delivery_id"].as_str().unwrap().to_string(),
            )
        }
    };

    // Enqueue 2 `when_idle` messages mirroring a local control proxy restart window regression
    let (msg1, del1) = send_one("codex-restart-1", "queued when_idle #1", "when_idle").await;
    tokio::time::sleep(Duration::from_millis(15)).await;
    let (msg2, del2) = send_one("codex-restart-2", "queued when_idle #2", "when_idle").await;

    // 2) Dispatch while local control proxy is down: MUST stay `prepared` with `codex_proxy_unavailable`
    //    and apply shared target-level backoff so msg2 is NOT hammered in the same pass!
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d1 = store.get_delivery(&del1).unwrap().unwrap();
        let m1 = store.get_message(&msg1).unwrap().unwrap();
        assert_eq!(d1["status"], "prepared", "connect refused must NOT become terminal unknown: {d1}");
        assert_eq!(m1["delivery_status"], "prepared");
        assert_eq!(d1["attempt_count"], 1);
        assert_eq!(d1["error"]["code"], "codex_proxy_unavailable");
        assert_eq!(d1["evidence"]["evidence"]["request_sent"], false);
        assert!(d1["evidence"]["retry_after_ms"].as_u64().unwrap_or(0) >= 2_000);

        let d2 = store.get_delivery(&del2).unwrap().unwrap();
        assert_eq!(d2["status"], "prepared");
        assert_eq!(d2["attempt_count"], 0, "shared target backoff must protect queued msg2 from storming");
    }

    // Immediate second pass while in shared backoff MUST NOT increase attempts
    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        assert_eq!(store.get_delivery(&del1).unwrap().unwrap()["attempt_count"], 1);
        assert_eq!(store.get_delivery(&del2).unwrap().unwrap()["attempt_count"], 0);
    }

    // 3) Bring mock Codex proxy v1 back up on the exact same port!
    let received_ids: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let server_errors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let drop_next_after_read = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let listener_v1 = TcpListener::bind(("127.0.0.1", proxy_port_v1)).await.unwrap();
    let recv_srv = Arc::clone(&received_ids);
    let errs_srv = Arc::clone(&server_errors);
    let drop_flag = Arc::clone(&drop_next_after_read);
    let tok_v1_srv = token_v1.to_string();

    let mock_v1 = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener_v1.accept().await else {
                break;
            };
            let recv_c = Arc::clone(&recv_srv);
            let errs_c = Arc::clone(&errs_srv);
            let drop_c = Arc::clone(&drop_flag);
            let tok_c = tok_v1_srv.clone();
            tokio::spawn(async move {
                let (headers, body) = match read_full_http_request(&mut sock).await {
                    Ok(pair) => pair,
                    Err(e) => {
                        errs_c.lock().unwrap().push(e);
                        return;
                    }
                };
                let hdr_low = headers.to_ascii_lowercase();
                if !headers.starts_with("POST /v1/communication/deliveries HTTP/1.1\r\n") {
                    errs_c.lock().unwrap().push(format!("unexpected request line: {headers}"));
                }
                if !hdr_low.contains(&format!("authorization: bearer {}\r\n", tok_c.to_ascii_lowercase())) {
                    errs_c.lock().unwrap().push("wrong bearer token on v1".to_string());
                }
                let req_json: Value = match serde_json::from_slice(&body) {
                    Ok(v) => v,
                    Err(e) => {
                        errs_c.lock().unwrap().push(format!("invalid JSON: {e}"));
                        return;
                    }
                };
                let did = req_json["delivery_id"].as_str().unwrap_or("").to_string();
                let tid = req_json["target"]["conversation_id"].as_str().unwrap_or("").to_string();
                recv_c.lock().unwrap().push(did.clone());

                if drop_c.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    // Simulate proxy crash AFTER receiving the complete POST request
                    drop(sock);
                    return;
                }

                let mut delivery_rec = req_json.clone();
                if let Some(obj) = delivery_rec.as_object_mut() {
                    obj.remove("retry_failed_before_send");
                    obj.insert("thread_id".to_string(), json!(tid));
                    obj.insert("outcome".to_string(), json!("accepted"));
                    obj.insert("request_sent".to_string(), json!(true));
                    obj.insert("turn_id".to_string(), json!(format!("turn_{did}")));
                    obj.insert("injection_method".to_string(), json!("turn/start"));
                }
                let resp_body = json!({
                    "ok": true,
                    "delivery": delivery_rec
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    // 4) Run REAL background dispatcher loop and verify both queued `when_idle` messages recover in FIFO order!
    let bg_handles = engine.spawn_background_loops();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let both_accepted = {
            let store = engine.lock_store();
            let s1 = store.get_delivery(&del1).unwrap().unwrap()["status"].as_str().unwrap_or("").to_string();
            let s2 = store.get_delivery(&del2).unwrap().unwrap()["status"].as_str().unwrap_or("").to_string();
            s1 == "accepted" && s2 == "accepted"
        };
        if both_accepted {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for background dispatcher to redeliver queued Codex messages; server_errors={:?}",
            *server_errors.lock().unwrap()
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    assert!(server_errors.lock().unwrap().is_empty(), "v1 server errors: {:?}", *server_errors.lock().unwrap());
    assert_eq!(*received_ids.lock().unwrap(), vec![del1.clone(), del2.clone()]);
    {
        let store = engine.lock_store();
        for (mid, did) in [(&msg1, &del1), (&msg2, &del2)] {
            let d = store.get_delivery(did).unwrap().unwrap();
            let m = store.get_message(mid).unwrap().unwrap();
            assert_eq!(d["status"], "accepted");
            assert_eq!(m["delivery_status"], "accepted");
            assert!(d["error"].is_null(), "error must be cleared after recovery: {d}");
        }
    }

    // Stop background loop before deterministic Phase 2 & hot-reload assertions
    engine.shutdown.cancel();
    for h in bg_handles {
        let _ = h.await;
    }

    // 5) Fail-closed negative check: post-send disconnect MUST become `unknown` and NEVER retry!
    // Rebuild fresh engine token-free shutdown? No, `dispatch_pending_once` checks `engine.shutdown.is_cancelled()`,
    // so run Steps 5-7 against a fresh engine bound to the same `conn_file` or test directly before shutdown!
    // Wait: re-open engine on the same `state_dir` and `conn_file` to verify clean persistence too!
    let store2 = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let engine2 = CoreEngine::build(store2, (*engine.config).clone(), state_dir.clone(), None).unwrap();

    drop_next_after_read.store(true, std::sync::atomic::Ordering::SeqCst);
    let (msg3, del3) = {
        let res = handle_send_message(
            &engine2,
            &principal,
            &caller,
            &json!({
                "target": target,
                "dedupe_key": "codex-post-send-drop",
                "text": "must fail closed on post-send reset",
                "delivery_policy": "when_idle",
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        (
            res["message"]["message_id"].as_str().unwrap().to_string(),
            res["delivery"]["delivery_id"].as_str().unwrap().to_string(),
        )
    };
    dispatch_pending_once(&engine2).await;
    {
        let store = engine2.lock_store();
        let d3 = store.get_delivery(&del3).unwrap().unwrap();
        let m3 = store.get_message(&msg3).unwrap().unwrap();
        assert_eq!(d3["status"], "unknown", "post-send reset MUST remain fail-closed unknown: {d3}");
        assert_eq!(m3["delivery_status"], "unknown");
        assert_eq!(d3["error"]["code"], "adapter_error");
        assert_eq!(d3["attempt_count"], 1);
    }
    // Verify mock_v1 received `del3` EXACTLY ONCE (no silent internal retry on post-send Unconfirmed!)
    assert_eq!(
        *received_ids.lock().unwrap(),
        vec![del1.clone(), del2.clone(), del3.clone()],
        "post-send disconnect must never cause an internal retry"
    );

    // 6) Port + Token + Relay rotation hot-reload: stop v1 proxy, spin up v2 on a NEW port & token,
    //    and update `connection_file` (with a new `relay` object & `content_read_token`).
    mock_v1.abort();
    let _ = mock_v1.await;

    let listener_v2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port_v2 = listener_v2.local_addr().unwrap().port();
    let active_v2_token = Arc::new(Mutex::new("mock-codex-token-v2-9876543210".to_string()));
    let active_v2_read_token = Arc::new(Mutex::new("mock-codex-read-v2-9876543210".to_string()));
    let v2_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let v2_unauth_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let v2_server_errors: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let v2_received_payloads: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let tok_v2_ref = Arc::clone(&active_v2_token);
    let rtok_v2_ref = Arc::clone(&active_v2_read_token);
    let v2_hits_srv = Arc::clone(&v2_hits);
    let v2_unauth_srv = Arc::clone(&v2_unauth_hits);
    let v2_errs_srv = Arc::clone(&v2_server_errors);
    let v2_payloads_srv = Arc::clone(&v2_received_payloads);
    let tid_srv = codex_thread_id.to_string();

    let mock_v2 = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener_v2.accept().await else {
                break;
            };
            let tok_ref = Arc::clone(&tok_v2_ref);
            let rtok_ref = Arc::clone(&rtok_v2_ref);
            let hits_c = Arc::clone(&v2_hits_srv);
            let unauth_c = Arc::clone(&v2_unauth_srv);
            let errs_c = Arc::clone(&v2_errs_srv);
            let payloads_c = Arc::clone(&v2_payloads_srv);
            let tid_c = tid_srv.clone();
            tokio::spawn(async move {
                let (headers, body) = match read_full_http_request(&mut sock).await {
                    Ok(pair) => pair,
                    Err(e) => {
                        errs_c.lock().unwrap().push(e);
                        return;
                    }
                };
                let hdr_low = headers.to_ascii_lowercase();
                if !hdr_low.contains(&format!("host: 127.0.0.1:{proxy_port_v2}\r\n")) {
                    errs_c.lock().unwrap().push(format!("wrong Host header on v2: {headers}"));
                }

                // Support read-only `/v1/threads/list` for `status.rs` hot-reload verification
                if headers.starts_with("POST /v1/threads/list HTTP/1.1\r\n") {
                    let expected_rtok = rtok_ref.lock().unwrap().clone();
                    if !hdr_low.contains(&format!("authorization: bearer {}\r\n", expected_rtok.to_ascii_lowercase())) {
                        let err_body = json!({ "ok": false, "error": { "code": "unauthorized" } }).to_string();
                        let resp = format!(
                            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            err_body.len(),
                            err_body
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                        return;
                    }
                    let list_body = json!({
                        "threads": [{ "thread_id": tid_c, "status": "idle", "title": "v2 thread" }],
                        "next_cursor": null
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        list_body.len(),
                        list_body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    return;
                }

                if !headers.starts_with("POST /v1/communication/deliveries HTTP/1.1\r\n") {
                    errs_c.lock().unwrap().push(format!("unexpected v2 request line: {headers}"));
                    return;
                }
                let expected_tok = tok_ref.lock().unwrap().clone();
                if !hdr_low.contains(&format!("authorization: bearer {}\r\n", expected_tok.to_ascii_lowercase())) {
                    unauth_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let err_body = json!({ "ok": false, "error": { "code": "unauthorized" } }).to_string();
                    let resp = format!(
                        "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        err_body.len(),
                        err_body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    return;
                }
                let req_json: Value = match serde_json::from_slice(&body) {
                    Ok(v) => v,
                    Err(e) => {
                        errs_c.lock().unwrap().push(format!("invalid v2 JSON body: {e}"));
                        return;
                    }
                };
                let did = req_json["delivery_id"].as_str().unwrap_or("").to_string();
                let mid = req_json["message_id"].as_str().unwrap_or("").to_string();
                let tid = req_json["target"]["conversation_id"].as_str().unwrap_or("").to_string();
                if did.is_empty() || mid.is_empty() || tid.is_empty() {
                    errs_c.lock().unwrap().push(format!("missing ids in v2 payload: {req_json}"));
                    return;
                }
                payloads_c.lock().unwrap().push(req_json.clone());
                hits_c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut delivery_rec = req_json;
                if let Some(obj) = delivery_rec.as_object_mut() {
                    obj.remove("retry_failed_before_send");
                    obj.insert("thread_id".to_string(), json!(tid));
                    obj.insert("outcome".to_string(), json!("accepted"));
                    obj.insert("request_sent".to_string(), json!(true));
                    obj.insert("turn_id".to_string(), json!(format!("turn_v2_{did}")));
                    obj.insert("injection_method".to_string(), json!("turn/start"));
                }
                let resp_body = json!({
                    "ok": true,
                    "delivery": delivery_rec
                })
                .to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_body.len(),
                    resp_body
                );
                if let Err(e) = sock.write_all(resp.as_bytes()).await {
                    errs_c.lock().unwrap().push(format!("v2 write response failed: {e}"));
                }
            });
        }
    });

    // Update connection_file to v2 port + v2 token + new relay metadata while engine2 still caches v1!
    let cached_v1 = engine2.get_codex_client("codex-local").expect("v1 cached");
    fs::write(
        &conn_file,
        json!({
            "base_url": format!("http://127.0.0.1:{proxy_port_v2}"),
            "token": "mock-codex-token-v2-9876543210",
            "content_read_token": "mock-codex-read-v2-9876543210",
            "relay": { "route": "v2-relay", "rev": 2 }
        })
        .to_string(),
    )
    .unwrap();

    // Send a `human_message` so we ALSO prove `payload["relay"]` updates atomically on hot-reload!
    let mut human_principal = principal.clone();
    human_principal.origin_kinds = vec!["human_message".to_string()];
    let (msg4, del4) = {
        let res = handle_send_message(
            &engine2,
            &human_principal,
            &caller,
            &json!({
                "target": target,
                "dedupe_key": "codex-hot-reload-port",
                "text": "hot reload across port rotation with relay update",
                "origin": { "kind": "human_message", "channel": "catlink", "source_ref": "owner-catlink" },
                "delivery_policy": "when_idle",
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        (
            res["message"]["message_id"].as_str().unwrap().to_string(),
            res["delivery"]["delivery_id"].as_str().unwrap().to_string(),
        )
    };
    dispatch_pending_once(&engine2).await;
    {
        let store = engine2.lock_store();
        let d4 = store.get_delivery(&del4).unwrap().unwrap();
        let m4 = store.get_message(&msg4).unwrap().unwrap();
        assert_eq!(d4["status"], "accepted", "port rotation must hot-reload & accept seamlessly: {d4}");
        assert_eq!(m4["delivery_status"], "accepted");
    }
    assert_eq!(
        v2_received_payloads.lock().unwrap()[0]["relay"],
        json!({ "route": "v2-relay", "rev": 2 }),
        "hot-reload must propagate updated relay object into human_message payload"
    );

    // Concurrency regression (P1-1): a stale caller passing `cached_v1` MUST receive v2 and NEVER roll back the cache!
    let stale_reload = engine2
        .reload_codex_client_if_changed(Some("codex-local"), Some(cached_v1.as_ref()))
        .expect("stale caller must receive already-advanced v2 client");
    assert_eq!(stale_reload.base_origin(), format!("http://127.0.0.1:{proxy_port_v2}"));
    assert_eq!(
        engine2.get_codex_client("codex-local").unwrap().base_origin(),
        format!("http://127.0.0.1:{proxy_port_v2}")
    );

    // 7) Same-port token rotation: proxy v2 rotates token to v3 and rejects old v2 token with 401 unauthorized
    *active_v2_token.lock().unwrap() = "mock-codex-token-v3-abcdef0123".to_string();
    fs::write(
        &conn_file,
        json!({
            "base_url": format!("http://127.0.0.1:{proxy_port_v2}"),
            "token": "mock-codex-token-v3-abcdef0123",
            "content_read_token": "mock-codex-read-v2-9876543210"
        })
        .to_string(),
    )
    .unwrap();

    let (msg5, del5) = {
        let res = handle_send_message(
            &engine2,
            &principal,
            &caller,
            &json!({
                "target": target,
                "dedupe_key": "codex-hot-reload-token",
                "text": "hot reload across same-port token rotation",
                "delivery_policy": "when_idle",
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        (
            res["message"]["message_id"].as_str().unwrap().to_string(),
            res["delivery"]["delivery_id"].as_str().unwrap().to_string(),
        )
    };
    let tk_v2 = engine2
        .lock_store()
        .get_delivery(&del5)
        .unwrap()
        .unwrap()["target_key"]
        .as_str()
        .unwrap()
        .to_string();
    engine2.clear_target_when_idle_backoff(&tk_v2);
    dispatch_pending_once(&engine2).await;
    {
        let store = engine2.lock_store();
        let d5 = store.get_delivery(&del5).unwrap().unwrap();
        let m5 = store.get_message(&msg5).unwrap().unwrap();
        assert_eq!(d5["status"], "accepted", "same-port 401 token rotation must hot-reload & accept: {d5}");
        assert_eq!(m5["delivery_status"], "accepted");
    }
    assert_eq!(v2_unauth_hits.load(std::sync::atomic::Ordering::SeqCst), 1, "expected exactly 1 stale-token 401 before hot-reload");
    assert_eq!(v2_hits.load(std::sync::atomic::Ordering::SeqCst), 2, "expected both v2 and v3 deliveries to succeed");

    // 8) Cold-start missing `connection_file` + concurrent cold reload (`previous = None`) + `status.rs` live probe
    let cold_conn = root.join("cold-codex-conn.json");
    let cold_state = root.join("cold-state");
    fs::create_dir_all(&cold_state).unwrap();
    let mut cold_cfg = (*engine2.config).clone();
    cold_cfg.adapters[0]
        .extra
        .insert("connection_file".to_string(), json!(cold_conn.to_string_lossy()));
    let cold_store = CoreStore::open(&cold_state.join("core.sqlite")).unwrap();
    let cold_engine = CoreEngine::build(cold_store, cold_cfg, cold_state, None).unwrap();
    assert!(cold_engine.get_codex_client("codex-local").is_none());

    // While file is absent, `get_status` for codex host reports `host_online: false` (configured but unavailable)
    let st_down = comm_core::serve::engine::status::handle_get_status(
        &cold_engine,
        &principal,
        &caller,
        &json!({ "machine_id": "development", "host": "codex", "surface": "desktop" }),
    )
    .await
    .unwrap();
    assert_eq!(st_down["host_online"], false);

    // Now materialize `cold_conn` and fire 2 concurrent cold reloads (`previous = None`): BOTH must get `Some(client)`!
    fs::write(
        &cold_conn,
        json!({
            "base_url": format!("http://127.0.0.1:{proxy_port_v2}"),
            "token": "mock-codex-token-v3-abcdef0123",
            "content_read_token": "mock-codex-read-v2-9876543210"
        })
        .to_string(),
    )
    .unwrap();
    let (r_a, r_b) = tokio::join!(
        async { cold_engine.reload_codex_client_if_changed(Some("codex-local"), None) },
        async { cold_engine.reload_codex_client_if_changed(Some("codex-local"), None) },
    );
    assert!(r_a.is_some() && r_b.is_some(), "both concurrent cold reloads must succeed");

    let st_up = comm_core::serve::engine::status::handle_get_status(
        &cold_engine,
        &principal,
        &caller,
        &json!({ "machine_id": "development", "host": "codex", "surface": "desktop" }),
    )
    .await
    .unwrap();
    assert_eq!(st_up["host_online"], true, "codex host must flip online after cold connection_file appears: {st_up}");

    assert!(
        v2_server_errors.lock().unwrap().is_empty(),
        "v2 mock server reported protocol/parse errors: {:?}",
        *v2_server_errors.lock().unwrap()
    );

    mock_v2.abort();
    let _ = fs::remove_dir_all(&root);
}
