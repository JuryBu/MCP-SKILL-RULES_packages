//! End-to-end integration tests for Antigravity cold-boot `CASCADE_RUN_STATUS_NOT_LOADED`
//! recognition, zero-RAM-bloat status probing, 2-byte on-demand warm-load delivery,
//! cold snapshot reads, and `list_conversations(scope="host", host="antigravity")`
//! subagent filtering, timestamp-descending ordering, and cursor pagination.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use comm_core::serve::config::ServiceConfig;
use comm_core::serve::engine::{CoreEngine, EngineToolAdapter};
use comm_core::serve::hosts::antigravity::{AntigravityLsClient, ResolvedLsEndpoint};
use comm_core::serve::http::RunningMcpHttpServer;
use comm_core::serve::store::CoreStore;
use http::{header, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use rusqlite::Connection;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const TEST_TOKEN: &str = "test_token_ag_not_loaded_0123456789";

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "comm-core-ag-cold-{}-{}-{}",
        label,
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[derive(Default)]
struct ColdMockLs {
    live_summaries: HashMap<String, Value>,
    persisted_summaries: HashMap<String, Value>,
    persisted_steps: HashMap<String, Vec<Value>>,
    sent_messages: Vec<Value>,
    step_rpc_calls: Vec<(String, u64)>,
    all_traj_hits: AtomicUsize,
}

async fn spawn_cold_mock_ls(state: Arc<Mutex<ColdMockLs>>) -> (u16, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 65536];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let raw = String::from_utf8_lossy(&buf[..n]);
                let first_line = raw.lines().next().unwrap_or("");
                let path = first_line.split_whitespace().nth(1).unwrap_or("");
                let body_str = raw.split("\r\n\r\n").nth(1).unwrap_or("{}");
                let req_json: Value = serde_json::from_str(body_str).unwrap_or_else(|_| json!({}));

                let (status_code, resp_body) = if path.ends_with("/GetAllCascadeTrajectories") {
                    let g = st.lock().unwrap();
                    g.all_traj_hits.fetch_add(1, Ordering::Relaxed);
                    (200u16, json!({ "trajectorySummaries": g.live_summaries }))
                } else if path.ends_with("/GetCascadeTrajectorySteps") {
                    let cid = req_json
                        .get("cascadeId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let offset = req_json
                        .get("stepOffset")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let mut g = st.lock().unwrap();
                    g.step_rpc_calls.push((cid.clone(), offset));
                    // Simulate real Antigravity v2.39.0 LS: reading persisted steps loads trajectory into RAM
                    let found = if g.live_summaries.contains_key(&cid) {
                        true
                    } else if let Some(persisted) = g.persisted_summaries.get(&cid).cloned() {
                        g.live_summaries.insert(cid.clone(), persisted);
                        true
                    } else {
                        false
                    };
                    if !found {
                        (404u16, json!({ "code": "not_found", "message": "trajectory not found" }))
                    } else {
                        let all_steps = g.persisted_steps.get(&cid).cloned().unwrap_or_default();
                        let slice: Vec<Value> = if (offset as usize) >= all_steps.len() {
                            Vec::new()
                        } else {
                            all_steps[(offset as usize)..].to_vec()
                        };
                        if slice.is_empty() {
                            (200, json!({}))
                        } else {
                            (200, json!({ "steps": slice }))
                        }
                    }
                } else if path.ends_with("/SendUserCascadeMessage") {
                    let mut g = st.lock().unwrap();
                    g.sent_messages.push(req_json);
                    (200, json!({}))
                } else {
                    (200, json!({}))
                };

                let bytes = serde_json::to_vec(&resp_body).unwrap();
                let reason = if status_code == 200 { "OK" } else { "Not Found" };
                let header = format!(
                    "HTTP/1.1 {status_code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                let _ = sock.write_all(header.as_bytes()).await;
                let _ = sock.write_all(&bytes).await;
            });
        }
    });
    (port, handle)
}

async fn call_tool(url: &str, name: &str, args: Value) -> Value {
    let client: Client<_, Full<Bytes>> = Client::builder(TokioExecutor::new())
        .pool_max_idle_per_host(0)
        .build_http();
    let body = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": { "name": name, "arguments": args }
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
    let parsed: Value = serde_json::from_slice(&raw).unwrap();
    parsed["result"].clone()
}

fn seed_antigravity_data_dir(ag_dir: &PathBuf) {
    let conv_dir = ag_dir.join("conversations");
    fs::create_dir_all(&conv_dir).unwrap();
    let db_path = ag_dir.join("conversation_summaries.db");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         CREATE TABLE conversation_summaries (
            conversation_id text PRIMARY KEY,
            title text NOT NULL DEFAULT '',
            preview text NOT NULL DEFAULT '',
            step_count integer NOT NULL DEFAULT 0,
            last_modified_time datetime NOT NULL,
            workspace_uris text NOT NULL DEFAULT '',
            status text NOT NULL DEFAULT '',
            source text NOT NULL DEFAULT '',
            agent_name text NOT NULL DEFAULT '',
            parent_conversation_id text NOT NULL DEFAULT '',
            nesting_depth integer NOT NULL DEFAULT 0,
            killed numeric NOT NULL DEFAULT 0,
            last_user_input_step_index integer NOT NULL DEFAULT -1
         );",
    )
    .unwrap();

    let rows: Vec<(&str, &str, &str, i64, &str, &str, &str, &str, &str, i64, i64, i64, bool)> = vec![
        // Live RUNNING root (older in DB than live LS)
        (
            "11111111-1111-4111-8111-111111111111",
            "在线运行根对话",
            "在线运行根对话",
            100,
            "2026-12-09 12:00:00.000+00:00",
            r#"["file:///c%3A/Work/core-repo"]"#,
            "CASCADE_RUN_STATUS_IDLE",
            "",
            "",
            0,
            0,
            95,
            true,
        ),
        // Live IDLE root
        (
            "22222222-2222-4222-8222-222222222222",
            "在线空闲根对话",
            "在线空闲根对话",
            50,
            "2026-12-09 11:00:00.000+00:00",
            r#"["file:///c%3A/Work/%E4%B8%AD%E6%96%87%E7%9B%AE%E5%BD%95"]"#,
            "CASCADE_RUN_STATUS_IDLE",
            "",
            "",
            0,
            0,
            45,
            true,
        ),
        // Cold large root conversation (NOT in live LS memory!)
        (
            "33333333-3333-4333-8333-333333333333",
            "冷重启未加载大对话",
            "冷重启未加载大对话",
            14121,
            "2026-12-09 10:30:00.1234567+00:00",
            r#"["file:///c%3A/Work/%E7%9B%91%E6%8E%A7%E9%A1%B9%E7%9B%AE"]"#,
            "CASCADE_RUN_STATUS_IDLE",
            "",
            "",
            0,
            0,
            14085,
            true,
        ),
        // Cold root conversation #2 (for cold snapshot test, untouched by warm-load test)
        (
            "44444444-4444-4444-8444-444444444444",
            "冷快照目标对话",
            "冷快照目标对话",
            12,
            "2026-12-08 22:00:00.000+00:00",
            "[]",
            "CASCADE_RUN_STATUS_IDLE",
            "",
            "",
            0,
            0,
            10,
            true,
        ),
        // Cold legacy root with empty title -> fallback to preview
        (
            "55555555-5555-4555-8555-555555555555",
            "",
            "早期预览标题回退对话",
            18,
            "2026-11-01 08:00:00.000+00:00",
            "[]",
            "CASCADE_RUN_STATUS_IDLE",
            "",
            "",
            0,
            0,
            16,
            true,
        ),
        // Subagent row (MUST NEVER appear in list or status or warm-load!)
        (
            "66666666-6666-4666-8666-666666666666",
            "",
            "",
            31,
            "2026-12-09 12:20:00.000+00:00",
            "[]",
            "CASCADE_RUN_STATUS_IDLE",
            "",
            "monitor",
            1,
            1,
            -1,
            true,
        ),
        // Phantom deleted row (no backing `.db` file -> MUST be excluded!)
        (
            "77777777-7777-4777-8777-777777777777",
            "已删除幽灵对话",
            "已删除幽灵对话",
            20,
            "2026-12-09 12:15:00.000+00:00",
            "[]",
            "CASCADE_RUN_STATUS_IDLE",
            "",
            "",
            0,
            0,
            18,
            false,
        ),
    ];

    for (cid, title, preview, steps, lmt, ws, st, src, agent, depth, killed, last_ui, create_file) in rows {
        let parent = if depth > 0 {
            "33333333-3333-4333-8333-333333333333"
        } else {
            ""
        };
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            (cid, title, preview, steps, lmt, ws, st, src, agent, parent, depth, killed, last_ui),
        )
        .unwrap();
        if create_file {
            fs::write(conv_dir.join(format!("{cid}.db")), b"sqlite-stub").unwrap();
        }
    }
}

#[tokio::test]
async fn antigravity_cold_not_loaded_status_listing_pagination_warm_delivery_and_snapshot() {
    let root = temp_dir("e2e");
    let state_dir = root.join("actor-state");
    let ag_data_dir = root.join("ag-data");
    fs::create_dir_all(&state_dir).unwrap();
    seed_antigravity_data_dir(&ag_data_dir);

    let mock_state = Arc::new(Mutex::new(ColdMockLs::default()));
    {
        let mut g = mock_state.lock().unwrap();
        // Live LS memory: 2 root conversations + 3 unnamed subagents (reproduces exact reboot state!)
        g.live_summaries.insert(
            "11111111-1111-4111-8111-111111111111".to_string(),
            json!({
                "summary": "在线运行根对话",
                "status": "CASCADE_RUN_STATUS_RUNNING",
                "stepCount": 120,
                "lastModifiedTime": "2026-12-09T12:35:00.000Z",
                "trajectoryMetadata": { "rootConversationId": "11111111-1111-4111-8111-111111111111" }
            }),
        );
        g.live_summaries.insert(
            "22222222-2222-4222-8222-222222222222".to_string(),
            json!({
                "summary": "在线空闲根对话",
                "status": "CASCADE_RUN_STATUS_IDLE",
                "stepCount": 52,
                "lastModifiedTime": "2026-12-09T11:30:00.000Z",
                "trajectoryMetadata": { "rootConversationId": "22222222-2222-4222-8222-222222222222" }
            }),
        );
        // Brand-new live root not yet flushed into conversation_summaries.db
        g.live_summaries.insert(
            "88888888-8888-4888-8888-888888888888".to_string(),
            json!({
                "summary": "刚新建尚未落盘根对话",
                "status": "CASCADE_RUN_STATUS_IDLE",
                "stepCount": 2,
                "lastModifiedTime": "2026-12-09T12:40:00.000Z",
                "trajectoryMetadata": { "rootConversationId": "88888888-8888-4888-8888-888888888888" }
            }),
        );
        // 3 unnamed subagents resident in LS memory (must be filtered out of list & status!)
        for idx in 1..=3 {
            let sub_id = format!("aaaa000{idx}-0000-4000-8000-00000000000{idx}");
            g.live_summaries.insert(
                sub_id,
                json!({
                    "status": "CASCADE_RUN_STATUS_IDLE",
                    "stepCount": 10,
                    "lastModifiedTime": "2026-12-09T12:39:00.000Z",
                    "trajectoryMetadata": { "rootConversationId": "11111111-1111-4111-8111-111111111111" }
                }),
            );
        }

        // Persisted cold trajectories that LS will load on-demand upon GetCascadeTrajectorySteps
        g.persisted_summaries.insert(
            "33333333-3333-4333-8333-333333333333".to_string(),
            json!({
                "summary": "冷重启未加载大对话",
                "status": "CASCADE_RUN_STATUS_IDLE",
                "stepCount": 14121,
                "lastUserInputStepIndex": 14085,
                "lastModifiedTime": "2026-12-09T10:30:00.123Z",
                "trajectoryMetadata": { "rootConversationId": "33333333-3333-4333-8333-333333333333" }
            }),
        );
        g.persisted_summaries.insert(
            "44444444-4444-4444-8444-444444444444".to_string(),
            json!({
                "summary": "冷快照目标对话",
                "status": "CASCADE_RUN_STATUS_IDLE",
                "stepCount": 4,
                "lastModifiedTime": "2026-12-08T22:00:00.000Z",
                "trajectoryMetadata": { "rootConversationId": "44444444-4444-4444-8444-444444444444" }
            }),
        );
        g.persisted_steps.insert(
            "44444444-4444-4444-8444-444444444444".to_string(),
            vec![
                json!({
                    "type": "CORTEX_STEP_TYPE_USER_INPUT",
                    "userInput": { "items": [{ "text": "冷重启前的问题" }], "clientMessageId": "normal-1" }
                }),
                json!({
                    "type": "CORTEX_STEP_TYPE_USER_INPUT",
                    "userInput": { "items": [{ "text": "自动恢复噪声" }], "clientMessageId": "d1:plan-model-recovery" }
                }),
                json!({
                    "type": "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                    "plannerResponse": { "response": "冷重启前的完整回答" }
                }),
            ],
        );
    }

    let (ls_port, _ls_task) = spawn_cold_mock_ls(Arc::clone(&mock_state)).await;

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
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
                    { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
                ],
                "allowed_host_lists": [
                    { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
                ],
                "allowed_host_snapshots": [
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
    }))
    .unwrap();

    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let creds = cfg.build_credentials().unwrap();
    let mut engine = CoreEngine::build(store, cfg, state_dir.clone(), None).unwrap();
    let mock_ag = AntigravityLsClient::new(PathBuf::from("mock_ls.exe"), None, 5000)
        .with_data_dir(Some(ag_data_dir.clone()))
        .with_static_endpoints(vec![ResolvedLsEndpoint {
            pid: 9999,
            csrf: "mock-csrf".to_string(),
            ports: vec![ls_port],
            known_http_port: Some(ls_port),
            known_https_port: None,
            host_pid: None,
            host_ports: vec![],
        }]);
    Arc::get_mut(&mut engine).unwrap().ag_client = Some(Arc::new(mock_ag));
    let _bg = engine.spawn_background_loops();
    let server = RunningMcpHttpServer::bind(0, creds, Arc::new(EngineToolAdapter(Arc::clone(&engine))))
        .await
        .unwrap();
    let url = server.url.clone();

    let caller = json!({
        "machine_id": "development",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "11111111-1111-4111-8111-111111111111"
    });

    // 1) Cold large conversation `get_status` -> NOT_LOADED, exists=true, can_deliver=true, ZERO step RPCs!
    let cold_st = call_tool(
        &url,
        "communication_get_status",
        json!({
            "caller": caller,
            "host": "antigravity",
            "conversation_id": "33333333-3333-4333-8333-333333333333"
        }),
    )
    .await;
    let sc = &cold_st["structuredContent"];
    assert_eq!(sc["host_online"], true, "cold_st: {cold_st}");
    assert_eq!(sc["conversation_exists"], true, "cold_st: {cold_st}");
    assert_eq!(sc["conversation_running"], false, "cold_st: {cold_st}");
    assert_eq!(sc["can_deliver"], true, "cold_st: {cold_st}");
    assert_eq!(sc["raw_status"], "CASCADE_RUN_STATUS_NOT_LOADED");
    assert!(
        mock_state.lock().unwrap().step_rpc_calls.is_empty(),
        "read-only get_status MUST NOT trigger GetCascadeTrajectorySteps to bloat LS RAM!"
    );

    // 2) Negative status checks: subagent (disk & live), phantom deleted, and nonexistent UUID
    for bad_cid in [
        "66666666-6666-4666-8666-666666666666",
        "aaaa0001-0000-4000-8000-000000000001",
        "77777777-7777-4777-8777-777777777777",
        "99999999-9999-4999-8999-999999999999",
    ] {
        let res = call_tool(
            &url,
            "communication_get_status",
            json!({ "caller": caller, "host": "antigravity", "conversation_id": bad_cid }),
        )
        .await;
        assert_eq!(
            res["structuredContent"]["conversation_exists"], false,
            "bad_cid={bad_cid} should not exist: {res}"
        );
        assert_eq!(res["structuredContent"]["can_deliver"], false);
    }
    assert!(
        mock_state.lock().unwrap().step_rpc_calls.is_empty(),
        "none of the negative status checks should invoke step RPCs!"
    );

    // 3) `list_conversations(scope="host", host="antigravity")` with pagination, ordering, filtering
    let page1 = call_tool(
        &url,
        "communication_list_conversations",
        json!({ "caller": caller, "scope": "host", "host": "antigravity", "limit": 2 }),
    )
    .await;
    let p1 = &page1["structuredContent"];
    assert_eq!(p1["coverage_source"], "desktop_catalog", "page1: {page1}");
    assert_eq!(p1["partial"], false);
    assert_eq!(p1["has_more"], true);
    assert_eq!(p1["total_returned"], 2);
    let p1_ids: Vec<&str> = p1["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["conversation_id"].as_str().unwrap())
        .collect();
    // Order: 8888 (12:40 live) -> 1111 (12:35 live running)
    assert_eq!(
        p1_ids,
        vec![
            "88888888-8888-4888-8888-888888888888",
            "11111111-1111-4111-8111-111111111111"
        ]
    );
    assert_eq!(p1["conversations"][1]["status"], "running");
    assert_eq!(p1["conversations"][1]["workspace"], "core-repo");

    let c1 = p1["next_cursor"].as_str().unwrap().to_string();
    let page2 = call_tool(
        &url,
        "communication_list_conversations",
        json!({ "caller": caller, "scope": "host", "host": "antigravity", "limit": 2, "cursor": c1 }),
    )
    .await;
    let p2 = &page2["structuredContent"];
    assert_eq!(p2["has_more"], true, "page2: {page2}");
    let p2_ids: Vec<&str> = p2["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["conversation_id"].as_str().unwrap())
        .collect();
    // Order: 2222 (11:30 live idle) -> 3333 (10:30 cold NOT_LOADED)
    assert_eq!(
        p2_ids,
        vec![
            "22222222-2222-4222-8222-222222222222",
            "33333333-3333-4333-8333-333333333333"
        ]
    );
    assert_eq!(p2["conversations"][0]["status"], "idle");
    assert_eq!(p2["conversations"][0]["workspace"], "中文目录");
    assert_eq!(p2["conversations"][1]["status"], "unknown");
    assert_eq!(p2["conversations"][1]["raw_status"], "CASCADE_RUN_STATUS_NOT_LOADED");
    assert_eq!(p2["conversations"][1]["workspace"], "监控项目");

    let c2 = p2["next_cursor"].as_str().unwrap().to_string();
    let page3 = call_tool(
        &url,
        "communication_list_conversations",
        json!({ "caller": caller, "scope": "host", "host": "antigravity", "limit": 2, "cursor": c2 }),
    )
    .await;
    let p3 = &page3["structuredContent"];
    assert_eq!(p3["has_more"], false, "page3: {page3}");
    assert!(p3["next_cursor"].is_null());
    let p3_ids: Vec<&str> = p3["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["conversation_id"].as_str().unwrap())
        .collect();
    assert_eq!(
        p3_ids,
        vec![
            "44444444-4444-4444-8444-444444444444",
            "55555555-5555-4555-8555-555555555555"
        ]
    );
    assert_eq!(p3["conversations"][1]["title"], "早期预览标题回退对话");

    // Invalid cursor returns structured `invalid_cursor`
    let bad_cur = call_tool(
        &url,
        "communication_list_conversations",
        json!({ "caller": caller, "scope": "host", "host": "antigravity", "cursor": "broken-cursor" }),
    )
    .await;
    assert_eq!(bad_cur["structuredContent"]["error"]["code"], "invalid_cursor");

    // 4) Cold `read_recent_snapshot` fetches tail steps cleanly and skips recovery steps
    let snap = call_tool(
        &url,
        "communication_read_recent_snapshot",
        json!({
            "caller": caller,
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "44444444-4444-4444-8444-444444444444"
            },
            "last_rounds": 2
        }),
    )
    .await;
    let msgs = snap["structuredContent"]["messages"].as_array().unwrap();
    assert_eq!(msgs.len(), 2, "snap: {snap}");
    assert_eq!(msgs[0]["text"], "冷重启前的问题");
    assert_eq!(msgs[1]["text"], "冷重启前的完整回答");

    // 5) Cold `send_message` triggers 2-byte warm-load (`stepOffset >= 99_999_999`) then delivers!
    let send_res = call_tool(
        &url,
        "communication_send_message",
        json!({
            "caller": caller,
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "33333333-3333-4333-8333-333333333333"
            },
            "dedupe_key": "cold-wake-send-1",
            "text": "冷唤醒实测消息"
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

    let wait_res = call_tool(
        &url,
        "communication_wait",
        json!({
            "caller": caller,
            "message_id": msg_id,
            "after_cursor": cursor0,
            "until": "delivery",
            "timeout_ms": 3000
        }),
    )
    .await;
    assert_eq!(wait_res["structuredContent"]["matched"], true, "wait_res: {wait_res}");

    {
        let g = mock_state.lock().unwrap();
        let warm_call = g
            .step_rpc_calls
            .iter()
            .find(|(cid, off)| cid == "33333333-3333-4333-8333-333333333333" && *off >= 99_999_999);
        assert!(
            warm_call.is_some(),
            "expected ultra-lightweight warm-load stepOffset >= 99_999_999, got {:?}",
            g.step_rpc_calls
        );
        assert!(
            g.sent_messages.iter().any(|m| {
                m["cascadeId"] == "33333333-3333-4333-8333-333333333333"
                    && m["items"][0]["text"]
                        .as_str()
                        .is_some_and(|t| t.contains("冷唤醒实测消息"))
            }),
            "expected SendUserCascadeMessage to cold conversation, got {:?}",
            g.sent_messages
        );
    }

    // 6) Subagent MUST NOT be warm-loaded or delivered on send_message
    let sub_send = call_tool(
        &url,
        "communication_send_message",
        json!({
            "caller": caller,
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "66666666-6666-4666-8666-666666666666"
            },
            "dedupe_key": "cold-subagent-reject-1",
            "text": "should never reach subagent"
        }),
    )
    .await;
    assert!(sub_send["structuredContent"]["message"]["message_id"].is_string());
    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    {
        let g = mock_state.lock().unwrap();
        assert!(
            !g.step_rpc_calls
                .iter()
                .any(|(cid, _)| cid == "66666666-6666-4666-8666-666666666666"),
            "subagent must never be warm-loaded: {:?}",
            g.step_rpc_calls
        );
        assert!(
            !g.sent_messages
                .iter()
                .any(|m| m["cascadeId"] == "66666666-6666-4666-8666-666666666666"),
            "subagent must never receive SendUserCascadeMessage: {:?}",
            g.sent_messages
        );
    }

    let target = json!({
        "machine_id": caller["machine_id"], "host": "antigravity", "surface": "desktop",
        "conversation_id": snap["structuredContent"]["target"]["conversation_id"],
    });
    let prefix = format!("{}🐈", "甲".repeat(1199));
    let long_text = format!("{}{}", prefix, "尾".repeat(1645));
    mock_state.lock().unwrap().persisted_steps.insert(
        target["conversation_id"].as_str().unwrap().to_string(),
        vec![
            json!({"userInput": {"userResponse": long_text}}),
            json!({"plannerResponse": {"modifiedResponse": format!("{prefix}末")}}),
            json!({"userInput": {"items": [{"text": "乙".repeat(1198)}, {"text": "🐈"}]}}),
            json!({"plannerResponse": {"response": "丙".repeat(1199)}}),
        ],
    );
    let current = call_tool(
        &url,
        "communication_read_recent_snapshot",
        json!({"caller":caller, "target":target, "last_rounds":3}),
    )
    .await;
    let local = &current["structuredContent"];
    let preview = local["messages"].as_array().unwrap();
    assert_eq!(preview.len(), 4);
    assert_eq!(preview[0]["role"], "user");
    assert_eq!(preview[1]["role"], "assistant");
    assert_eq!(preview[0]["text"], prefix);
    assert_eq!(preview[1]["text"], prefix);
    assert_eq!(preview[2]["text"], format!("{}\n🐈", "乙".repeat(1198)));
    assert_eq!(preview[3]["text"], "丙".repeat(1199));
    for (item, original) in preview.iter().zip([2845, 1201, 1200, 1199]) {
        assert_eq!(item["truncated"], original > 1200);
        assert_eq!(item["original_chars"], original);
    }
    let hint = local["preview_hint"].as_str().unwrap();
    assert!(hint.contains("communication_get_message"));
    assert!(hint.contains("conversation_read_original"));
    assert!(snap["structuredContent"].get("preview_hint").is_none());
    assert!(!current.to_string().contains("尾尾"));
    verify_snapshot_rounds(&engine, &target, local).await;

    engine.shutdown.cancel();
    server.close();
    let _ = fs::remove_dir_all(&root);
}

async fn verify_snapshot_rounds(engine: &Arc<CoreEngine>, target: &Value, local: &Value) {
    use comm_core::serve::engine::errors::EngineError;
    use comm_core::serve::engine::inbound_relay::ingest_relay_inbound_event;
    use comm_core::serve::engine::relay_bridge::parse_peer_inbound_policy;
    use comm_core::serve::engine::RelayBridge;
    use comm_core::serve::relay::{RelayInboundEvent, RelaySendRequest, RelaySendResult};
    use comm_core::serve::store::StoreIdentity;
    use futures_util::future::BoxFuture;

    #[derive(Default)]
    struct CaptureSnapshot(Mutex<Option<RelaySendRequest>>);

    impl RelayBridge for CaptureSnapshot {
        fn send_frame(
            &self,
            request: RelaySendRequest,
        ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>> {
            *self.0.lock().unwrap() = Some(request);
            Box::pin(async {
                Ok(RelaySendResult {
                    relay_id: "snapshot-response".into(),
                    transport_mode: "cloud".into(),
                    node_id: None,
                    bundle_id: None,
                })
            })
        }

        fn query_remote_status(
            &self,
            _: &str,
            _: &StoreIdentity,
        ) -> BoxFuture<'static, Result<Value, EngineError>> {
            unreachable!()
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
            unreachable!()
        }

        fn query_remote_snapshot(
            &self,
            _: &str,
            _: &StoreIdentity,
            _: &StoreIdentity,
            _: usize,
        ) -> BoxFuture<'static, Result<Value, EngineError>> {
            unreachable!()
        }
    }

    let bridge = Arc::new(CaptureSnapshot::default());
    engine.attach_relay_bridge(bridge.clone());
    let peer = "fixture-reader";
    let policy = parse_peer_inbound_policy(
        &json!({"inbound_scopes": [{
            "machine_id":engine.local_machine_id, "host":"antigravity", "surface":"desktop"
        }]}),
        &engine.local_machine_id,
        peer,
    );
    engine.set_relay_peer_policies([(peer.to_owned(), policy)].into());
    let caller_id = uuid::Uuid::new_v4().to_string();
    let event = RelayInboundEvent {
        relay_id: "snapshot-request".into(),
        from_machine: peer.into(),
        op: "snapshot_query".into(),
        seq: 1,
        frame: json!({
            "source":format!("codex/desktop/{caller_id}"),
            "meta":{
                "request_id":"preview-shortening",
                "caller":{"machine_id":peer,"host":"codex","surface":"desktop","conversation_id":caller_id},
                "target":target, "last_rounds":5
            }
        }),
        attachments: vec![],
        received_at: chrono::Utc::now().to_rfc3339(),
        transport_mode: "cloud".into(),
    };
    assert!(ingest_relay_inbound_event(engine, event).await);
    let frame = bridge.0.lock().unwrap().take().unwrap();
    assert_eq!(frame.op, "snapshot_reply");
    assert_eq!(frame.meta["ok"], true);
    assert_eq!(frame.meta["structured_body"], true);
    let reply: Value = serde_json::from_str(&frame.body).unwrap();
    assert_eq!(reply["messages"], local["messages"]);
    assert_eq!(reply["rounds"], local["messages"]);
    assert_eq!(reply["preview_hint"], local["preview_hint"]);
    assert!(!frame.body.contains("尾尾"));
}

#[tokio::test]
async fn antigravity_fallback_when_summary_db_is_absent_handles_not_loaded_and_resident_listing() {
    let root = temp_dir("fallback-no-db");
    let state_dir = root.join("actor-state");
    fs::create_dir_all(&state_dir).unwrap();

    let mock_state = Arc::new(Mutex::new(ColdMockLs::default()));
    {
        let mut g = mock_state.lock().unwrap();
        g.live_summaries.insert(
            "11111111-1111-4111-8111-111111111111".to_string(),
            json!({
                "summary": "活跃对话A",
                "status": "CASCADE_RUN_STATUS_IDLE",
                "stepCount": 10,
                "lastModifiedTime": "2026-12-09T12:00:00.000Z",
                "trajectoryMetadata": { "rootConversationId": "11111111-1111-4111-8111-111111111111" }
            }),
        );
        // Subagent in live memory must still be filtered out in resident_index mode
        g.live_summaries.insert(
            "bbbb0001-0000-4000-8000-000000000001".to_string(),
            json!({
                "status": "CASCADE_RUN_STATUS_IDLE",
                "stepCount": 5,
                "lastModifiedTime": "2026-12-09T12:05:00.000Z",
                "trajectoryMetadata": { "rootConversationId": "11111111-1111-4111-8111-111111111111" }
            }),
        );
        g.persisted_summaries.insert(
            "22222222-2222-4222-8222-222222222222".to_string(),
            json!({
                "summary": "无库兜底冷对话",
                "status": "CASCADE_RUN_STATUS_IDLE",
                "stepCount": 2,
                "lastModifiedTime": "2026-12-09T10:00:00.000Z",
                "trajectoryMetadata": { "rootConversationId": "22222222-2222-4222-8222-222222222222" }
            }),
        );
        g.persisted_steps.insert(
            "22222222-2222-4222-8222-222222222222".to_string(),
            vec![json!({
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "metadata": {
                    "sourceTrajectoryStepInfo": {
                        "cascadeId": "22222222-2222-4222-8222-222222222222",
                        "trajectoryId": "traj-fallback-2",
                        "stepIndex": 0
                    }
                },
                "userInput": { "items": [{ "text": "hello" }] }
            })],
        );
    }

    let (ls_port, _ls_task) = spawn_cold_mock_ls(Arc::clone(&mock_state)).await;
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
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
                    { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
                ],
                "allowed_host_lists": [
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
    }))
    .unwrap();

    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let creds = cfg.build_credentials().unwrap();
    let mut engine = CoreEngine::build(store, cfg, state_dir.clone(), None).unwrap();
    let mock_ag = AntigravityLsClient::new(PathBuf::from("mock_ls.exe"), None, 5000)
        .with_data_dir(None)
        .with_static_endpoints(vec![ResolvedLsEndpoint {
            pid: 9998,
            csrf: "mock-csrf".to_string(),
            ports: vec![ls_port],
            known_http_port: Some(ls_port),
            known_https_port: None,
            host_pid: None,
            host_ports: vec![],
        }]);
    Arc::get_mut(&mut engine).unwrap().ag_client = Some(Arc::new(mock_ag));
    let _bg = engine.spawn_background_loops();
    let server = RunningMcpHttpServer::bind(0, creds, Arc::new(EngineToolAdapter(Arc::clone(&engine))))
        .await
        .unwrap();
    let url = server.url.clone();

    let caller = json!({
        "machine_id": "development",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "11111111-1111-4111-8111-111111111111"
    });

    // 1) Listing falls back cleanly to `resident_index` and still strips unnamed subagents
    let listed = call_tool(
        &url,
        "communication_list_conversations",
        json!({ "caller": caller, "scope": "host", "host": "antigravity", "limit": 10 }),
    )
    .await;
    let sc_list = &listed["structuredContent"];
    assert_eq!(sc_list["coverage_source"], "resident_index");
    assert_eq!(sc_list["partial"], true);
    assert_eq!(sc_list["total_returned"], 1);
    assert_eq!(
        sc_list["conversations"][0]["conversation_id"],
        "11111111-1111-4111-8111-111111111111"
    );

    // 2) Cold conversation still recognized as NOT_LOADED via LS fallback when catalog db is absent
    let st_ok = call_tool(
        &url,
        "communication_get_status",
        json!({
            "caller": caller,
            "host": "antigravity",
            "conversation_id": "22222222-2222-4222-8222-222222222222"
        }),
    )
    .await;
    assert_eq!(st_ok["structuredContent"]["conversation_exists"], true, "st_ok: {st_ok}");
    assert_eq!(st_ok["structuredContent"]["can_deliver"], true);
    assert_eq!(st_ok["structuredContent"]["raw_status"], "CASCADE_RUN_STATUS_NOT_LOADED");

    // 3) Truly nonexistent UUID returns exists=false
    let st_missing = call_tool(
        &url,
        "communication_get_status",
        json!({
            "caller": caller,
            "host": "antigravity",
            "conversation_id": "99999999-9999-4999-8999-999999999999"
        }),
    )
    .await;
    assert_eq!(st_missing["structuredContent"]["conversation_exists"], false);
    assert_eq!(st_missing["structuredContent"]["can_deliver"], false);

    engine.shutdown.cancel();
    server.close();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn when_idle_gates_in_core_and_injects_directly_without_ls_when_idle_queue() {
    let root = temp_dir("when-idle-direct-inject");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();

    let target_cid = "33333333-3333-4333-8333-333333333333";
    let ls_state = Arc::new(Mutex::new(ColdMockLs::default()));
    {
        let mut g = ls_state.lock().unwrap();
        // Start RUNNING with an active background cron task (`notFullyIdle=true, backgroundTaskCount=1`)
        g.live_summaries.insert(
            target_cid.to_string(),
            json!({
                "status": "CASCADE_RUN_STATUS_RUNNING",
                "stepCount": 42,
                "notFullyIdle": true,
                "backgroundTaskCount": 1,
                "summary": "Cron-guarded live thread"
            }),
        );
    }
    let (ls_port, ls_handle) = spawn_cold_mock_ls(Arc::clone(&ls_state)).await;

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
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
                    { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
                ],
                "allowed_host_lists": [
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
    }))
    .unwrap();

    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let creds = cfg.build_credentials().unwrap();
    let mut engine = CoreEngine::build(store, cfg, state_dir.clone(), None).unwrap();
    let mock_ag = AntigravityLsClient::new(PathBuf::from("mock_ls.exe"), None, 5000)
        .with_data_dir(None)
        .with_static_endpoints(vec![ResolvedLsEndpoint {
            pid: 9997,
            csrf: "mock-csrf".to_string(),
            ports: vec![ls_port],
            known_http_port: Some(ls_port),
            known_https_port: None,
            host_pid: None,
            host_ports: vec![],
        }]);
    Arc::get_mut(&mut engine).unwrap().ag_client = Some(Arc::new(mock_ag));
    let _bg = engine.spawn_background_loops();
    let server =
        RunningMcpHttpServer::bind(0, creds, Arc::new(EngineToolAdapter(Arc::clone(&engine))))
            .await
            .unwrap();
    let url = server.url.clone();

    let caller = json!({
        "machine_id": "development",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "11111111-1111-4111-8111-111111111111"
    });

    // 1) While target is RUNNING, Core's own `when_idle` gate MUST hold the message in `prepared/busy`
    //    without calling `SendUserCascadeMessage`.
    let send_res = call_tool(
        &url,
        "communication_send_message",
        json!({
            "caller": caller,
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": target_cid
            },
            "delivery_policy": "when_idle",
            "text": "hook completion notice"
        }),
    )
    .await;
    let mid = send_res["structuredContent"]["message"]["message_id"]
        .as_str()
        .unwrap()
        .to_string();
    let did = send_res["structuredContent"]["delivery"]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();
    let target_key = send_res["structuredContent"]["delivery"]["target_key"]
        .as_str()
        .unwrap()
        .to_string();

    tokio::time::sleep(std::time::Duration::from_millis(350)).await;
    {
        let g = ls_state.lock().unwrap();
        assert!(
            g.sent_messages.is_empty(),
            "when_idle MUST NOT send while target is RUNNING: {:?}",
            g.sent_messages
        );
    }
    let mid_busy = call_tool(
        &url,
        "communication_get_message",
        json!({ "caller": caller, "message_id": mid }),
    )
    .await;
    assert_eq!(mid_busy["structuredContent"]["delivery"]["status"], "prepared");
    assert_eq!(
        mid_busy["structuredContent"]["delivery"]["error"]["code"],
        "busy"
    );

    // 2) Target finishes its model turn (`CASCADE_RUN_STATUS_IDLE`) while still keeping a recurring
    //    background timer (`notFullyIdle: true, backgroundTaskCount: 1`). Core MUST deliver directly
    //    using `MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION` so LS never traps it in the UI queue.
    {
        let mut g = ls_state.lock().unwrap();
        g.live_summaries.insert(
            target_cid.to_string(),
            json!({
                "status": "CASCADE_RUN_STATUS_IDLE",
                "stepCount": 44,
                "notFullyIdle": true,
                "backgroundTaskCount": 1,
                "summary": "Cron-guarded idle thread"
            }),
        );
    }
    engine.clear_target_when_idle_backoff(&target_key);
    engine.clear_delivery_backoff(&did);
    engine.wake_dispatcher();

    let mut accepted = false;
    for _ in 0..30 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let check = call_tool(
            &url,
            "communication_get_message",
            json!({ "caller": caller, "message_id": mid }),
        )
        .await;
        if check["structuredContent"]["delivery"]["status"] == "accepted" {
            accepted = true;
            break;
        }
    }
    assert!(
        accepted,
        "when_idle message should be accepted promptly once target status becomes IDLE"
    );

    let sent = ls_state.lock().unwrap().sent_messages.clone();
    assert_eq!(sent.len(), 1);
    assert_eq!(
        sent[0]["deliveryStrategy"],
        "MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION",
        "must inject directly once Core's when_idle gate passes, never passing LS WHEN_IDLE"
    );

    ls_handle.abort();
    engine.shutdown.cancel();
    server.close();
    let _ = fs::remove_dir_all(&root);
}
