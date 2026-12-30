use std::convert::Infallible;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use comm_core::serve::config::ServiceConfig;
use comm_core::serve::engine::{CoreEngine, EngineToolAdapter};
use comm_core::serve::hosts::antigravity::{AntigravityLsClient, ResolvedLsEndpoint};
use comm_core::serve::http::RunningMcpHttpServer;
use comm_core::serve::store::CoreStore;
use http::{header, Method, Request, Response};
use http_body_util::{BodyExt, Full};
use hyper::service::service_fn;
use hyper_util::client::legacy::Client;
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde_json::{json, Value};
use tokio::net::TcpListener;

const CALLER: &str = "11111111-1111-4111-8111-111111111111";
const TARGET: &str = "22222222-2222-4222-8222-222222222222";
const TEST_TOKEN: &str = "synthetic-mcp-credential-read-tests";
const LIST: &str = "communication_list_conversations";
const SNAPSHOT: &str = "communication_read_recent_snapshot";
const STATUS: &str = "communication_get_status";

struct FakeHost {
    port: u16,
    calls: Arc<Mutex<Vec<(String, Value, Option<String>)>>>,
    listener: tokio::task::JoinHandle<()>,
}

impl Drop for FakeHost {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

impl FakeHost {
    async fn start(handler: impl Fn(&str, &Value) -> (u16, Value) + Send + Sync + 'static) -> Self {
        let handler = Arc::new(handler);
        let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = socket.local_addr().unwrap().port();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let recorded = calls.clone();
        let listener = tokio::spawn(async move {
            while let Ok((stream, _)) = socket.accept().await {
                let history = recorded.clone();
                let handler = Arc::clone(&handler);
                tokio::spawn(async move {
                    let service = service_fn(move |req: Request<hyper::body::Incoming>| {
                        let log = history.clone();
                        let handler = Arc::clone(&handler);
                        async move {
                            let path = req.uri().path().to_owned();
                            let view = req
                                .headers()
                                .get("x-codex-snapshot-view")
                                .map(|value| value.to_str().unwrap().to_string());
                            let bytes = req.into_body().collect().await.unwrap().to_bytes();
                            let body: Value = serde_json::from_slice(&bytes).unwrap();
                            let (status, reply) = handler(&path, &body);
                            log.lock().unwrap().push((path, body, view));
                            Ok::<_, Infallible>(
                                Response::builder()
                                    .status(status)
                                    .header(header::CONTENT_TYPE, "application/json")
                                    .body(Full::new(Bytes::from(reply.to_string())))
                                    .unwrap(),
                            )
                        }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Self {
            port,
            calls,
            listener,
        }
    }

    fn count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}

struct Fixture {
    server: Option<RunningMcpHttpServer>,
    engine: Option<Arc<CoreEngine>>,
    dir: PathBuf,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(server) = self.server.take() {
            server.close();
        }
        drop(self.engine.take());
        let _ = fs::remove_file(self.dir.join("conn.json"));
        let _ = fs::remove_dir(&self.dir);
    }
}

fn write_connection(dir: &std::path::Path, port: u16, read_token: Option<&str>) {
    let mut cfg = json!({
        "base_url": format!("http://127.0.0.1:{port}"),
        "token": "synthetic-only-control"
    });
    if let Some(token) = read_token {
        cfg["content_read_token"] = json!(token);
    }
    fs::write(dir.join("conn.json"), cfg.to_string()).unwrap();
}

impl Fixture {
    async fn new(port: u16, live_ports: &[u16]) -> Self {
        let dir = std::env::temp_dir().join(format!("comm-read-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        write_connection(&dir, port, Some("synthetic-read-only"));
        let hosts = ["codex", "antigravity", "windsurf"];
        let scopes: Vec<_> = hosts
            .iter()
            .map(|host| {
                json!({
                    "machine_id":"test", "host":host, "surface":"desktop"
                })
            })
            .collect();
        let routes: Vec<_> = scopes
            .iter()
            .zip(["codex-local-control", "antigravity-ls", "windsurf-acp"])
            .map(|(scope, adapter)| {
                let mut route = scope.clone();
                route["adapter_id"] = json!(adapter);
                route["capabilities"] = json!({"when_idle":true,"next_model_boundary":true});
                route
            })
            .collect();
        let cfg: ServiceConfig = serde_json::from_value(json!({
            "local_machine_id":"test", "host":"127.0.0.1", "port":0,
            "principals":[{
                "id":"reader", "token": TEST_TOKEN,
                "identity":{"machine_id":"test","host":"codex","surface":"desktop","conversation_id":CALLER},
                "allowed_targets":["test-private"], "allowed_target_scopes":scopes,
                "allowed_host_lists":scopes, "allowed_host_snapshots":scopes,
                "origin_kinds":["agent_message"]
            }],
            "adapters":[{"id":"codex-local-control","kind":"codex_proxy",
                "connection_file":dir.join("conn.json"),"timeout_ms":1500},
                {"id":"test-qq","kind":"napcat_owner","base_url":format!("http://127.0.0.1:{port}/napcat/mcp"),
                 "route_key":"owner-private","conversation_id":"test-private"}],
            "targets":[{"machine_id":"test","host":"qq","surface":"private",
                "conversation_id":"test-private","binding_id":"test-private","binding_generation":1,
                "adapter_id":"test-qq","capabilities":{"when_idle":false,"next_model_boundary":true}}],
            "conversation_routes": routes
        })).unwrap();
        let credentials = cfg.build_credentials().unwrap();
        let store = CoreStore::open_in_memory().unwrap();
        let mut engine = CoreEngine::build(store, cfg, dir.clone(), None).unwrap();
        let endpoints = live_ports
            .iter()
            .map(|port| ResolvedLsEndpoint {
                pid: 100,
                csrf: "mock-csrf".to_owned(),
                ports: vec![*port],
                known_http_port: Some(*port),
                known_https_port: None,
                host_pid: None,
                host_ports: vec![],
            })
            .collect();
        let ag = AntigravityLsClient::new(dir.join("mock.exe"), None, 1000)
            .with_data_dir(Some(dir.join("empty-catalog")))
            .with_static_endpoints(endpoints);
        Arc::get_mut(&mut engine).unwrap().ag_client = Some(Arc::new(ag));
        let server = RunningMcpHttpServer::bind(
            0,
            credentials,
            Arc::new(EngineToolAdapter(Arc::clone(&engine))),
        )
        .await
        .unwrap();
        Self {
            server: Some(server),
            engine: Some(engine),
            dir,
        }
    }

    async fn call(&self, name: &str, host: &str) -> Value {
        self.call_with(name, host, json!({})).await
    }

    async fn call_with(&self, name: &str, host: &str, extra: Value) -> Value {
        let mut args = json!({
            "caller":{"machine_id":"test","host":"codex","surface":"desktop","conversation_id":CALLER}
        });
        let target =
            json!({"machine_id":"test","host":host,"surface":"desktop","conversation_id":TARGET});
        match name {
            SNAPSHOT => args["target"] = target,
            LIST => {
                args["scope"] = json!("host");
                args["host"] = json!(host);
            }
            STATUS if host == "qq" => args["binding_id"] = json!("test-private"),
            STATUS => args
                .as_object_mut()
                .unwrap()
                .extend(target.as_object().unwrap().clone()),
            _ => unreachable!(),
        }
        args.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let client: Client<_, Full<Bytes>> = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(0)
            .build_http();
        let req = Request::builder()
            .method(Method::POST)
            .uri(self.server.as_ref().unwrap().url.as_str())
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::AUTHORIZATION, format!("Bearer {TEST_TOKEN}"))
            .header("x-communication-core-shared-facade", "1")
            .body(Full::new(Bytes::from(
                json!({
                    "jsonrpc":"2.0","id":7,"method":"tools/call",
                    "params":{"name":name,"arguments":args}
                })
                .to_string(),
            )))
            .unwrap();
        let resp = client.request(req).await.unwrap();
        assert_eq!(resp.status(), 200);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let result: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(
            result["result"]["structuredContent"].is_object(),
            "{result}"
        );
        assert_eq!(
            result["result"]["isError"] == true,
            result["result"]["structuredContent"]["ok"] == false,
            "{result}"
        );
        assert!(!result.to_string().contains("DO_NOT_ECHO"));
        result["result"]["structuredContent"].clone()
    }
}

fn check_error(reply: &Value, op: &str, reason: &str) {
    let code = if op == SNAPSHOT {
        "host_snapshot_unavailable"
    } else {
        "host_list_unavailable"
    };
    assert_eq!(reply["ok"], false, "{reply}");
    assert_eq!(reply["error"]["code"], code, "{reply}");
    assert_eq!(reply["error"]["reason_code"], reason, "{reply}");
    assert!(
        reply["error"]["next_step"]
            .as_str()
            .is_some_and(|s| !s.is_empty()),
        "{reply}"
    );
}

#[tokio::test]
async fn codex_scope_refusal_is_not_an_empty_directory_or_unexplained_outage() {
    let peer = FakeHost::start(|_, _| {
        (
            403,
            json!({"error":{"code":"thread_read_not_allowed","message":"DO_NOT_ECHO"}}),
        )
    })
    .await;
    let core = Fixture::new(peer.port, &[]).await;
    check_error(
        &core.call(SNAPSHOT, "codex").await,
        SNAPSHOT,
        "codex_snapshot_not_allowed",
    );
    check_error(
        &core.call(LIST, "codex").await,
        LIST,
        "codex_list_not_allowed",
    );
    assert_eq!(peer.count(), 2);
}

#[tokio::test]
async fn codex_unreadable_turn_is_not_empty_or_a_truncation() {
    let peer = FakeHost::start(|_, _| (200, json!({
        "thread_id":TARGET, "preview_hint":"wrong",
        "turns":[{"turn_id":"turn-1","body_visibility":"unavailable","messages":[{"text":"DO_NOT_ECHO"}]}],
        "coverage":{"partial":true,"reasons":["visibility_unavailable"]}
    }))).await;
    let core = Fixture::new(peer.port, &[]).await;
    let result = core.call(SNAPSHOT, "codex").await;
    assert_eq!(result["turns"][0]["turn_id"], "turn-1");
    assert_eq!(result["turns"][0]["messages"], json!([]));
    assert_eq!(result["reason_code"], "codex_visibility_unavailable");
    assert_eq!(result["partial"], true);
    assert!(result["preview_hint"]
        .as_str()
        .unwrap()
        .contains("memory-store"));
}

#[tokio::test]
async fn offline_antigravity_and_unimplemented_reader_are_not_empty_results() {
    let core = Fixture::new(1, &[]).await;
    for op in [LIST, SNAPSHOT] {
        check_error(
            &core.call(op, "antigravity").await,
            op,
            "antigravity_host_offline",
        );
        check_error(&core.call(op, "windsurf").await, op, "host_unsupported");
    }
    let status = core.call(STATUS, "windsurf").await;
    assert!(status["host_online"].is_null() && status["can_deliver"].is_null());
    assert_eq!(status["reason_code"], "host_unsupported");
}

#[tokio::test]
async fn antigravity_step_failure_is_not_successful_empty_history() {
    let peer = FakeHost::start(|path, _| {
        if path.ends_with("GetAllCascadeTrajectories") {
            (
                200,
                json!({"trajectorySummaries":{(TARGET):{"stepCount":12}}}),
            )
        } else {
            (503, json!({"message":"DO_NOT_ECHO"}))
        }
    })
    .await;
    let core = Fixture::new(peer.port, &[peer.port]).await;
    check_error(
        &core.call(SNAPSHOT, "antigravity").await,
        SNAPSHOT,
        "antigravity_rpc_failed",
    );
}

#[tokio::test]
async fn a_directory_miss_does_not_prove_a_thread_was_deleted() {
    let peer = FakeHost::start(|path, _| {
        if path.ends_with("/list") {
            (200, json!({"threads":[], "next_cursor":null}))
        } else {
            (200, json!({"thread_id":TARGET, "turns":[{"status":"completed","body_visibility":"native_summary","messages":[{"role":"assistant","text":"summary"}]}],
                "coverage":{"partial":true,"reasons":["native_display_summary"]}}))
        }
    }).await;
    let core = Fixture::new(peer.port, &[]).await;
    let status = core.call(STATUS, "codex").await;
    assert_eq!(status["conversation_exists"], true, "{status}");
    let snapshot = core.call(SNAPSHOT, "codex").await;
    assert_eq!(snapshot["turns"][0]["messages"][0]["text"], "summary");
    assert!(snapshot["reason_code"].is_null());
    assert!(snapshot["preview_hint"].as_str().unwrap().contains("摘要"));
    let calls = peer.calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0].1, json!({"thread_id":TARGET,"limit":1}));
    assert!(calls[0].2.is_none() && calls[1].2.is_none());
    assert_eq!(calls[1].0, "/v1/threads/snapshot");
    assert_eq!(calls[2].2.as_deref(), Some("native_summary"));
}

#[tokio::test]
async fn valid_empty_responses_remain_successes() {
    let peer = FakeHost::start(|path, _| {
        if path.ends_with("/list") {
            (200, json!({"threads":[],"next_cursor":null}))
        } else if path.ends_with("/snapshot") {
            (
                200,
                json!({"thread_id":TARGET,"turns":[],"coverage":{"partial":false,"reasons":[]}}),
            )
        } else if path.ends_with("GetAllCascadeTrajectories") {
            (
                200,
                json!({"trajectorySummaries":{(TARGET):{"stepCount":0}}}),
            )
        } else {
            (200, json!({}))
        }
    })
    .await;
    let core = Fixture::new(peer.port, &[peer.port]).await;
    let list = core.call(LIST, "codex").await;
    assert_eq!(list["conversations"], json!([]));
    assert_ne!(list["partial"], true);
    assert_eq!(core.call(SNAPSHOT, "codex").await["turns"], json!([]));
    assert_eq!(
        core.call(SNAPSHOT, "antigravity").await["messages"],
        json!([])
    );
}

#[tokio::test]
async fn status_accepts_only_the_explicit_legacy_signal_for_pagination() {
    let peer = FakeHost::start(|_, request| {
        if request.get("thread_id").is_some() {
            (400, json!({"error":{"code":"invalid_thread_read_request"}}))
        } else if request.get("cursor").is_none() {
            (200, json!({"threads":[],"next_cursor":"next"}))
        } else {
            (
                200,
                json!({"threads":[{"thread_id":TARGET,"status":"running"}],"next_cursor":null}),
            )
        }
    })
    .await;
    let core = Fixture::new(peer.port, &[]).await;
    let found = core.call(STATUS, "codex").await;
    assert_eq!(found["conversation_running"], true, "{found}");
    let calls = peer.calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0].1, json!({"limit":1,"thread_id":TARGET}));
    assert_eq!(calls[1].1, json!({"limit":20}));
    assert_eq!(calls[2].1, json!({"limit":20,"cursor":"next"}));
    assert!(calls
        .iter()
        .all(|(path, _, view)| path.ends_with("/list") && view.is_none()));
}

#[tokio::test]
async fn status_never_falls_back_on_any_other_rejection() {
    for (status, code) in [
        (400, "invalid_thread_cursor"),
        (403, "invalid_thread_read_request"),
        (403, "thread_read_not_allowed"),
        (429, "thread_read_busy"),
        (504, "read_deadline"),
    ] {
        let peer = FakeHost::start(move |_, _| (status, json!({"error":{"code":code}}))).await;
        let core = Fixture::new(peer.port, &[]).await;
        let reply = core.call(STATUS, "codex").await;
        assert_eq!(reply["host_online"], true, "{reply}");
        assert!(
            reply["conversation_exists"].is_null() && reply["can_deliver"].is_null(),
            "{reply}"
        );
        assert_eq!(peer.count(), 1, "{status} {code}");
    }
}

#[tokio::test]
async fn codex_missing_desktop_distinguishes_proxy_reachability_without_retry_or_body_probe() {
    for partial in [false, true] {
        let peer = FakeHost::start(move |path, _| {
            if !partial {
                return (503, json!({"error":{"code":"native_connection_unavailable","message":"DO_NOT_ECHO"}}));
            }
            let mut reply = if path.ends_with("/snapshot") {
                json!({"thread_id":TARGET,"turns":[]})
            } else {
                json!({"threads":[],"next_cursor":null})
            };
            reply["coverage"] = json!({"partial":true,"reasons":["native_connection_unavailable"]});
            (200, reply)
        })
        .await;
        let core = Fixture::new(peer.port, &[]).await;
        let reason = "codex_native_connection_unavailable";
        let status = core.call(STATUS, "codex").await;
        assert_eq!(status["host_online"], true, "{status}");
        assert_eq!(status["raw_status"], "unknown");
        for key in ["conversation_exists", "conversation_running", "can_deliver"] {
            assert_eq!(status.get(key), Some(&Value::Null), "{status}");
        }
        assert_eq!(status["reason_code"], reason, "{status}");
        assert!(status["next_step"].as_str().unwrap().contains("桌面连接"));
        let list = core.call_with(LIST, "codex", json!({"limit":20})).await;
        let snapshot = core.call(SNAPSHOT, "codex").await;
        for (op, reply) in [(LIST, list), (SNAPSHOT, snapshot)] {
            check_error(&reply, op, reason);
            let message = reply["error"]["message"].as_str().unwrap();
            assert!(message.contains("没有可用的桌面连接"), "{reply}");
            assert!(!message.contains("关闭") && !message.contains("返回异常"));
        }
        let calls = peer.calls.lock().unwrap();
        assert_eq!(calls.len(), 3, "{calls:?}");
        assert_eq!(calls[0].1, json!({"thread_id":TARGET,"limit":1}));
        assert_eq!(calls[1].1["limit"], 20);
        assert!(calls[..2].iter().all(|(path, _, view)| path.ends_with("/list") && view.is_none()));
        assert!(calls[2].0.ends_with("/snapshot"));
        assert_eq!(calls[2].2.as_deref(), Some("native_summary"));
    }
}

#[tokio::test]
async fn ordinary_codex_503_still_recovers_with_a_smaller_page() {
    let peer = FakeHost::start(|_, request| {
        if request["limit"] == 5 {
            (200, json!({"threads":[{"thread_id":TARGET,"title":"Ready"}]}))
        } else {
            (503, json!({"error":{"code":"native_read_unavailable","message":"DO_NOT_ECHO"}}))
        }
    })
    .await;
    let core = Fixture::new(peer.port, &[]).await;
    let reply = core.call_with(LIST, "codex", json!({"limit":20})).await;
    assert_eq!(reply["conversations"].as_array().unwrap().len(), 1);
    assert_eq!(reply["partial"], true);
    assert_eq!(peer.count(), 2);
}

#[tokio::test]
async fn scoped_status_hit_never_reads_body_or_uses_old_pagination() {
    let peer = FakeHost::start(|_, _| {
        (
            200,
            json!({"threads":[{"thread_id":TARGET,"status":"idle"}]}),
        )
    })
    .await;
    let core = Fixture::new(peer.port, &[]).await;
    let reply = core.call(STATUS, "codex").await;
    assert_eq!(reply["conversation_exists"], true, "{reply}");
    assert_eq!(reply["conversation_running"], false);
    let calls = peer.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].1, json!({"thread_id":TARGET,"limit":1}));
    assert!(calls[0].2.is_none());
}

#[tokio::test]
async fn mixed_native_summary_and_hidden_turn_preserve_visible_text_and_truncation() {
    let peer = FakeHost::start(|_,_| (200,json!({
        "thread_id":TARGET,
        "turns":[{"body_visibility":"native_summary","messages":[{"role":"user","text":"摘要文字"}]},
                 {"body_visibility":"unavailable","messages":[]}],
        "coverage":{"partial":true,"reasons":["text_limited","native_display_summary","visibility_unavailable"]}
    }))).await;
    let core = Fixture::new(peer.port, &[]).await;
    let reply = core.call(SNAPSHOT, "codex").await;
    assert_eq!(reply["turns"][0]["messages"][0]["text"], "摘要文字");
    assert_eq!(reply["turns"][1]["messages"], json!([]));
    assert!(reply["reason_code"].is_null());
    let hint = reply["preview_hint"].as_str().unwrap();
    assert!(
        hint.contains("摘要") && hint.contains("有些") && hint.contains("部分正文"),
        "{hint}"
    );
}

#[tokio::test]
async fn codex_http_failures_are_bounded_and_do_not_reveal_upstream_messages() {
    for (status, code, reason) in [
        (401, "unauthorized", "codex_auth_failed"),
        (403, "native_connection_unavailable", "codex_snapshot_not_allowed"),
        (429, "thread_read_busy", "codex_read_busy"),
        (503, "native_read_unavailable", "codex_upstream_error"),
        (504, "read_deadline", "codex_read_timeout"),
        (200, "thread_read_not_allowed", "codex_snapshot_not_allowed"),
        (500, "DO_NOT_ECHO", "codex_upstream_error"),
    ] {
        let peer = FakeHost::start(move |_, _| {
            (
                status,
                json!({"error":{
                    "code":code,"message":"DO_NOT_ECHO","data":{"stack":"DO_NOT_ECHO"}
                }}),
            )
        })
        .await;
        let core = Fixture::new(peer.port, &[]).await;
        check_error(&core.call(SNAPSHOT, "codex").await, SNAPSHOT, reason);
        assert_eq!(peer.count(), 1);
    }
    let peer = FakeHost::start(|_,_| (403,json!({"error":{"code":"invalid_thread_read_request","message":"DO_NOT_ECHO".repeat(800)}}))).await;
    let core = Fixture::new(peer.port, &[]).await;
    check_error(
        &core.call(LIST, "codex").await,
        LIST,
        "codex_list_not_allowed",
    );
    assert_eq!(peer.count(), 1);
}

#[tokio::test]
async fn malformed_responses_and_wrong_thread_are_not_successful_read_results() {
    for reply in [
        json!({}),
        json!({"threads":null}),
        json!({"ok":false}),
        json!({"error":{"code":"thread_read_failed"}}),
    ] {
        let peer = FakeHost::start(move |_, _| (200, reply.clone())).await;
        let core = Fixture::new(peer.port, &[]).await;
        check_error(
            &core.call(LIST, "codex").await,
            LIST,
            "codex_upstream_error",
        );
    }
    let peer = FakeHost::start(|_, _| {
        (
            200,
            json!({"thread_id":CALLER,
        "turns":[{"messages":[{"role":"user","text":"DO_NOT_ECHO"}]}]}),
        )
    })
    .await;
    let core = Fixture::new(peer.port, &[]).await;
    check_error(
        &core.call(SNAPSHOT, "codex").await,
        SNAPSHOT,
        "codex_upstream_error",
    );
}

#[tokio::test]
async fn codex_bad_window_with_no_rows_preserves_cause_while_filter_misses_keep_cursor() {
    let peer = FakeHost::start(|path, request| {
        if path.ends_with("/snapshot") {
            (200,json!({"thread_id":TARGET,"turns":[],"coverage":{"partial":true,"reasons":["read_deadline"]}}))
        } else if request.get("cursor").is_some() {
            (200,json!({"threads":[{"thread_id":TARGET,"title":"A"}],"next_cursor":"more"}))
        } else {
            (200,json!({"threads":[],"coverage":{"partial":true,"reasons":["read_deadline"]}}))
        }
    }).await;
    let core = Fixture::new(peer.port, &[]).await;
    check_error(
        &core.call(SNAPSHOT, "codex").await,
        SNAPSHOT,
        "codex_read_timeout",
    );
    check_error(&core.call(LIST, "codex").await, LIST, "codex_read_timeout");
    let filtered = core
        .call_with(
            LIST,
            "codex",
            json!({"cursor":"start","query":"no-such-title"}),
        )
        .await;
    assert_eq!(filtered["conversations"], json!([]), "{filtered}");
    assert_eq!(filtered["has_more"], true);
    assert_eq!(filtered["next_cursor"], "more");
    assert_eq!(peer.count(), 4);
}

#[tokio::test]
async fn snapshot_uses_rotated_configuration_only_after_auth_failure() {
    let replacement = FakeHost::start(|_, _| (200, json!({"thread_id":TARGET,"turns":[]}))).await;
    for code in [401, 403] {
        let old = FakeHost::start(move |_,_| (code,json!({"error":{"code":if code==401 { "unauthorized" } else { "thread_read_not_allowed" }}}))).await;
        let core = Fixture::new(old.port, &[]).await;
        write_connection(
            &core.dir,
            replacement.port,
            Some("synthetic-rotated-read-only"),
        );
        let reply = core.call(SNAPSHOT, "codex").await;
        if code == 401 {
            assert_eq!(reply["turns"], json!([]), "{reply}");
        } else {
            check_error(&reply, SNAPSHOT, "codex_snapshot_not_allowed");
        }
        assert_eq!(old.count(), 1);
        assert_eq!(replacement.count(), 1);
    }
}

#[tokio::test]
async fn ag_failed_directory_is_distinct_from_a_valid_directory_without_the_target() {
    for (status, payload) in [
        (500, json!({})),
        (200, json!({"error":"DO_NOT_ECHO"})),
        (200, json!({"trajectorySummaries":42})),
    ] {
        let peer = FakeHost::start(move |_, _| (status, payload.clone())).await;
        let core = Fixture::new(peer.port, &[peer.port]).await;
        for op in [SNAPSHOT, LIST] {
            check_error(
                &core.call(op, "antigravity").await,
                op,
                "antigravity_rpc_failed",
            );
        }
    }
    let peer = FakeHost::start(|_, _| (200, json!({"trajectorySummaries":{}}))).await;
    let core = Fixture::new(peer.port, &[peer.port]).await;
    let list = core.call(LIST, "antigravity").await;
    assert_eq!(list["conversations"], json!([]), "{list}");
    assert_eq!(list["partial"], true);
    check_error(
        &core.call(SNAPSHOT, "antigravity").await,
        SNAPSHOT,
        "antigravity_conversation_not_found",
    );
}

#[tokio::test]
async fn ag_does_not_treat_a_tool_only_tail_as_empty_history() {
    let peer = FakeHost::start(|path, _| {
        if path.ends_with("GetAllCascadeTrajectories") {
            (
                200,
                json!({"trajectorySummaries":{(TARGET):{"stepCount":100}}}),
            )
        } else {
            (
                200,
                json!({"steps":[{"type":"CORTEX_STEP_TYPE_TOOL_CALL"}]}),
            )
        }
    })
    .await;
    let core = Fixture::new(peer.port, &[peer.port]).await;
    let reply = core.call(SNAPSHOT, "antigravity").await;
    assert_eq!(reply["partial"], true, "{reply}");
    assert_eq!(reply["messages"], json!([]));
    assert!(reply["preview_hint"].as_str().unwrap().contains("正文"));
    assert_eq!(peer.calls.lock().unwrap()[1].1["stepOffset"], 36);
}

#[tokio::test]
async fn ag_other_window_can_read_after_step_failure_but_another_cascade_cannot_leak() {
    let wrong = FakeHost::start(|path, _| {
        if path.ends_with("GetAllCascadeTrajectories") {
            (
                200,
                json!({"trajectorySummaries":{(TARGET):{"stepCount":2}}}),
            )
        } else {
            (
                200,
                json!({"steps":[{
                    "metadata":{"sourceTrajectoryStepInfo":{"cascadeId":CALLER}},
                    "userInput":{"items":[{"text":"DO_NOT_ECHO"}]}
                }]}),
            )
        }
    })
    .await;
    let good = FakeHost::start(|path, _| {
        if path.ends_with("GetAllCascadeTrajectories") {
            (
                200,
                json!({"trajectorySummaries":{(TARGET):{"stepCount":2}}}),
            )
        } else {
            (
                200,
                json!({"steps":[{"userInput":{"items":[{"text":"visible"}]}}]}),
            )
        }
    })
    .await;
    let core = Fixture::new(wrong.port, &[wrong.port, good.port]).await;
    let reply = core.call(SNAPSHOT, "antigravity").await;
    assert_eq!(reply["messages"][0]["text"], "visible", "{reply}");
    assert_eq!(reply["messages"][0]["truncated"], false);
    assert_eq!(good.count(), 2);
}

#[tokio::test]
async fn windsurf_has_explicit_guidance_for_each_unavailable_reader() {
    let core = Fixture::new(1, &[]).await;
    for op in [SNAPSHOT, LIST] {
        let reply = core.call(op, "windsurf").await;
        check_error(&reply, op, "host_unsupported");
        let next = reply["error"]["next_step"].as_str().unwrap();
        assert!(next.contains("memory-store") && next.contains("windsurf"));
    }
    let status = core.call(STATUS, "windsurf").await;
    assert_eq!(status["status_supported"], false);
    assert_eq!(status["reason_code"], "host_unsupported");
}

#[tokio::test]
async fn qq_api_responding_is_not_account_readiness() {
    for ready in [false, true] {
        let peer = FakeHost::start(move |_, request| {
            let result = match request["method"].as_str().unwrap() {
                "initialize" => json!({"protocolVersion":"2025-03-26"}),
                "notifications/initialized" => json!({}),
                "tools/call" => {
                    assert_eq!(request["params"]["name"], "napcat_status");
                    json!({"structuredContent":{"ok":true,"ready":ready,"reachable":true,
                        "runtimeStatus":{"online":ready,"good":true}}})
                }
                _ => unreachable!(),
            };
            (
                200,
                json!({"jsonrpc":"2.0","id":request["id"],"result":result}),
            )
        })
        .await;
        let core = Fixture::new(peer.port, &[]).await;
        let reply = core.call(STATUS, "qq").await;
        assert_eq!(reply["host_online"], ready, "{reply}");
        assert_eq!(reply["can_deliver"], ready);
        assert_eq!(peer.count(), 3);
    }
}

#[tokio::test]
async fn paired_caller_reads_actual_text_while_wrong_caller_never_reaches_ls() {
    use comm_core::serve::engine::status::handle_read_recent_snapshot;
    use comm_core::serve::store::StoreIdentity;

    let peer = FakeHost::start(|path, _| {
        if path.ends_with("GetAllCascadeTrajectories") {
            (
                200,
                json!({"trajectorySummaries":{(TARGET):{"stepCount":1}}}),
            )
        } else {
            (
                200,
                json!({"steps":[{"plannerResponse":{"response":"paired-ok"}}]}),
            )
        }
    })
    .await;
    let core = Fixture::new(peer.port, &[peer.port]).await;
    let engine = core.engine.as_ref().unwrap();
    let mut principal = engine.config.principals[0].clone();
    principal.allowed_target_scopes.clear();
    principal.allowed_targets.clear();
    let remote = json!({"machine_id":"peer","host":"antigravity","surface":"desktop","conversation_id":CALLER});
    let target = json!({"machine_id":"test","host":"antigravity","surface":"desktop","conversation_id":TARGET});
    let mut grant = target.clone();
    grant["caller"] = remote.clone();
    principal.allowed_host_snapshots = serde_json::from_value(json!([grant])).unwrap();
    let mut caller: StoreIdentity = serde_json::from_value(remote).unwrap();
    let args = json!({"target":target,"last_rounds":1});
    caller.conversation_id = TARGET.into();
    let denied = handle_read_recent_snapshot(engine, &principal, &caller, &args)
        .await
        .unwrap_err();
    assert_eq!(denied.code, "forbidden");
    assert_eq!(peer.count(), 0);
    caller.conversation_id = CALLER.into();
    let snapshot = handle_read_recent_snapshot(engine, &principal, &caller, &args)
        .await
        .unwrap();
    assert_eq!(snapshot["messages"][0]["text"], "paired-ok");
    assert_eq!(peer.count(), 2);
}

#[tokio::test]
async fn status_without_snapshot_grant_does_not_request_body_after_directory_miss() {
    use comm_core::serve::engine::status::handle_get_status;
    use comm_core::serve::store::StoreIdentity;

    let peer = FakeHost::start(|_, _| (200, json!({"threads":[],"next_cursor":null}))).await;
    let core = Fixture::new(peer.port, &[]).await;
    let engine = core.engine.as_ref().unwrap();
    let mut principal = engine.config.principals[0].clone();
    principal.allowed_host_snapshots.clear();
    let caller = StoreIdentity {
        machine_id: "test".into(),
        host: "codex".into(),
        surface: "desktop".into(),
        conversation_id: CALLER.into(),
    };
    let reply = handle_get_status(
        engine,
        &principal,
        &caller,
        &json!({"host":"codex","conversation_id":TARGET}),
    )
    .await
    .unwrap();
    assert_eq!(reply["reason_code"], "codex_status_unknown");
    assert!(reply["conversation_exists"].is_null() && reply["can_deliver"].is_null());
    assert_eq!(peer.count(), 1);
}

#[tokio::test]
async fn legacy_partial_timeout_stops_after_list_with_unknown_status() {
    let peer = FakeHost::start(|_, request| {
        if request.get("thread_id").is_some() {
            (400, json!({"error":{"code":"invalid_thread_read_request"}}))
        } else {
            (
                200,
                json!({"threads":[],"coverage":{"partial":true,"reasons":["read_deadline"]}}),
            )
        }
    })
    .await;
    let core = Fixture::new(peer.port, &[]).await;
    let reply = core.call(STATUS, "codex").await;
    assert_eq!(reply["reason_code"], "codex_read_timeout", "{reply}");
    assert!(reply["conversation_exists"].is_null() && reply["can_deliver"].is_null());
    let calls = peer.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert!(calls
        .iter()
        .all(|(path, _, view)| path.ends_with("/list") && view.is_none()));
}

#[tokio::test]
async fn ag_offline_or_failed_probe_cannot_establish_absence() {
    let broken = FakeHost::start(|_, _| (500, json!({}))).await;
    for endpoints in [vec![], vec![broken.port]] {
        let core = Fixture::new(broken.port, &endpoints).await;
        let reply = core.call(STATUS, "antigravity").await;
        assert_eq!(reply["host_online"], false, "{reply}");
        assert!(reply["conversation_exists"].is_null());
        assert!(reply["conversation_running"].is_null());
    }
}

#[tokio::test]
async fn ag_empty_first_window_does_not_hide_a_readable_second_window() {
    let first = FakeHost::start(|path, _| {
        if path.ends_with("GetAllCascadeTrajectories") {
            (
                200,
                json!({"trajectorySummaries":{(TARGET):{"stepCount":0}}}),
            )
        } else {
            (200, json!({}))
        }
    })
    .await;
    let second = FakeHost::start(|path, _| {
        if path.ends_with("GetAllCascadeTrajectories") {
            (
                200,
                json!({"trajectorySummaries":{(TARGET):{"stepCount":1}}}),
            )
        } else {
            (
                200,
                json!({"steps":[{"plannerResponse":{"response":"second-window"}}]}),
            )
        }
    })
    .await;
    let core = Fixture::new(first.port, &[first.port, second.port]).await;
    let reply = core.call(SNAPSHOT, "antigravity").await;
    assert_eq!(reply["messages"][0]["text"], "second-window");
    assert_eq!(first.count(), 2);
    assert_eq!(second.count(), 2);
}
