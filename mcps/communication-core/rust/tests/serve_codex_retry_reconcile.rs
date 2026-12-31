//! Comprehensive positive & negative regression suite for:
//! 1. Codex `retry_failed_before_send: true` strict receipt proof + legacy `kind="transport"` two-hop self-heal
//!    + `ProxyUnavailable` never setting retry + all 17+ incomplete/mismatched evidence negative mutations.
//! 2. Codex `unknown -> GET /v1/communication/deliveries/{delivery_id}` async reconciler:
//!    `accepted` promotion (including cross-machine `relay_inbound` `delivery_ack`), `busy` recovery to `prepared`
//!    followed by `retry_failed_before_send: true`, `failed_before_send`, and strict fail-closed on 404 / tampered receipt.
//! 3. Codex 30s production default timeout (preserved across `reload_codex_client_if_changed`), short test timeout,
//!    and explicit `adapter.extra.timeout_ms` override.
//! 4. Shared target-level `when_idle` backoff throttling sibling `when_idle` rows WITHOUT ever blocking urgent
//!    `next_model_boundary` sends to the same target (and urgent acceptance never prematurely clears `when_idle` backoff).
//! 5. Suppressing repeated identical-error `busy` event flooding in `message_events` while recording error transitions.
//! 6. `CoreEngine::with_store` (`spawn_blocking` + async gate) preventing a slow SQLite lock/WAL stall from starving
//!    Tokio async I/O workers even on a 2-worker runtime.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use comm_core::serve::config::ServiceConfig;
use comm_core::serve::engine::codex_delivery::{
    confirmed_codex_busy_retry, confirmed_codex_busy_retry_with_binding,
    reconcile_unknown_codex_deliveries_once,
};
use comm_core::serve::engine::messaging::{dispatch_pending_once, handle_send_message};
use comm_core::serve::engine::status::{handle_get_status, handle_resolve_target};
use comm_core::serve::engine::{CoreEngine, RelayBridge};
use comm_core::serve::relay::{RelaySendRequest, RelaySendResult};
use comm_core::serve::store::{identity_key, CoreStore, RelayAckRoute, StoreIdentity, WaitFor};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

fn temp_dir(prefix: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("comm-core-{prefix}-{}", Uuid::new_v4()));
    fs::create_dir_all(&p).unwrap();
    p
}

async fn read_full_http_request(
    sock: &mut tokio::net::TcpStream,
) -> Result<(String, String, Vec<u8>), String> {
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
    let req_line = header_str.lines().next().unwrap_or("").to_string();
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();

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
    Ok((method, path, buf[header_end..header_end + content_len].to_vec()))
}

async fn write_json_response(sock: &mut tokio::net::TcpStream, status: u16, body: &Value) {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        _ => "Error",
    };
    let payload = body.to_string();
    let raw = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    let _ = sock.write_all(raw.as_bytes()).await;
}

fn build_codex_engine(
    prefix: &str,
    port: u16,
    delivery_timeout_ms: u64,
    adapter_timeout_override: Option<u64>,
) -> (PathBuf, PathBuf, Arc<CoreEngine>) {
    let root = temp_dir(prefix);
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let conn_file = root.join("codex-control.json");
    fs::write(
        &conn_file,
        serde_json::to_string(&json!({
            "base_url": format!("http://127.0.0.1:{port}"),
            "token": "synthetic-codex-token-0123456789abcdef",
            "content_read_token": "synthetic-codex-read-0123456789abcdef",
            "relay": {
                "host": "codex",
                "conversation_id": "synthetic-relay-core"
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let mut adapter_obj = json!({
        "id": "codex-local-control",
        "kind": "codex_proxy",
        "connection_file": conn_file.to_string_lossy().to_string(),
    });
    if let Some(ov) = adapter_timeout_override {
        adapter_obj["timeout_ms"] = json!(ov);
    }

    let cfg_val = json!({
        "local_machine_id": "synthetic-dev",
        "multi_recipient_enabled": true,
        "delivery_timeout_ms": delivery_timeout_ms,
        "adapters": [adapter_obj],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "synthetic-ag-token-0123456789abcdef",
                "identity": {
                    "machine_id": "synthetic-dev",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "*"
                },
                "caller_scope": {
                    "machine_id": "synthetic-dev",
                    "host": "antigravity",
                    "surface": "desktop"
                },
                "allowed_targets": ["codex-partner-binding"],
                "allowed_target_scopes": [
                    { "machine_id": "synthetic-dev", "host": "codex", "surface": "desktop" }
                ],
                "origin_kinds": ["agent_message", "human_message"]
            }
        ],
        "targets": [
            {
                "machine_id": "synthetic-dev",
                "host": "codex",
                "surface": "desktop",
                "conversation_id": "synthetic-codex-thread-001",
                "binding_id": "codex-partner-binding",
                "binding_generation": 3,
                "adapter_id": "codex-local-control",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            }
        ],
        "conversation_routes": []
    });
    let cfg: ServiceConfig = serde_json::from_value(cfg_val).unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir, None).unwrap();
    (root, conn_file, engine)
}

fn default_caller() -> StoreIdentity {
    StoreIdentity {
        machine_id: "synthetic-dev".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "synthetic-ag-caller-001".to_string(),
    }
}

fn make_receipt_from_post(body: &Value, outcome: &str) -> Value {
    let mut rec = body.clone();
    if let Some(obj) = rec.as_object_mut() {
        obj.remove("retry_failed_before_send");
        let cid = body
            .pointer("/target/conversation_id")
            .and_then(Value::as_str)
            .unwrap_or("synthetic-codex-thread-001");
        obj.insert("thread_id".to_string(), json!(cid));
        obj.insert("outcome".to_string(), json!(outcome));
        obj.insert(
            "request_sent".to_string(),
            json!(outcome == "accepted"),
        );
        obj.insert(
            "turn_id".to_string(),
            if outcome == "accepted" {
                json!("turn_synthetic_001")
            } else {
                Value::Null
            },
        );
        obj.insert(
            "injection_method".to_string(),
            if outcome == "accepted" {
                json!("turn/start")
            } else {
                Value::Null
            },
        );
    }
    rec
}

struct MockRelayRecorder {
    sent: Arc<Mutex<Vec<RelaySendRequest>>>,
}

impl RelayBridge for MockRelayRecorder {
    fn send_frame(
        &self,
        req: RelaySendRequest,
    ) -> BoxFuture<'static, Result<RelaySendResult, comm_core::serve::engine::errors::EngineError>>
    {
        let sent = Arc::clone(&self.sent);
        Box::pin(async move {
            sent.lock().unwrap().push(req);
            Ok(RelaySendResult {
                relay_id: format!("crly_{}", Uuid::new_v4().simple()),
                transport_mode: "lan".to_string(),
                node_id: Some("synthetic-node".to_string()),
                bundle_id: None,
            })
        })
    }

    fn query_remote_status(
        &self,
        _target_machine: &str,
        _target: &StoreIdentity,
    ) -> BoxFuture<'static, Result<Value, comm_core::serve::engine::errors::EngineError>> {
        Box::pin(async { Ok(json!({})) })
    }

    fn query_remote_list(
        &self,
        _target_machine: &str,
        _host: &str,
        _surface: &str,
        _limit: usize,
        _query: Option<&str>,
        _cursor: Option<&str>,
    ) -> BoxFuture<'static, Result<Value, comm_core::serve::engine::errors::EngineError>> {
        Box::pin(async { Ok(json!({})) })
    }

    fn query_remote_snapshot(
        &self,
        _target_machine: &str,
        _caller: &StoreIdentity,
        _target: &StoreIdentity,
        _max_turns: usize,
    ) -> BoxFuture<'static, Result<Value, comm_core::serve::engine::errors::EngineError>> {
        Box::pin(async { Ok(json!({})) })
    }
}

#[tokio::test]
async fn codex_busy_retry_persists_receipt_and_resends_with_retry_flag_including_legacy_transport_upgrade() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();

    // Strict `:18631` idempotent ledger mirror:
    // If `existing` is busy(request_sent=false) and caller OMITS `retry_failed_before_send: true`,
    // return cached `busy` immediately without re-dispatching!
    let ledger: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let post_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let mode_busy: Arc<Mutex<bool>> = Arc::new(Mutex::new(true));

    let srv_ledger = Arc::clone(&ledger);
    let srv_bodies = Arc::clone(&post_bodies);
    let srv_busy = Arc::clone(&mode_busy);
    let srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let Ok((method, path, raw_body)) = read_full_http_request(&mut sock).await else {
                continue;
            };
            if method == "POST" && path == "/v1/communication/deliveries" {
                let body: Value = serde_json::from_slice(&raw_body).unwrap();
                srv_bodies.lock().unwrap().push(body.clone());
                let did = body["delivery_id"].as_str().unwrap().to_string();
                let retry = body.get("retry_failed_before_send").and_then(Value::as_bool) == Some(true);
                let receipt = {
                    let mut map = srv_ledger.lock().unwrap();
                    if let Some(existing) = map.get(&did) {
                        let can_retry = retry
                            && existing["outcome"] == "busy"
                            && existing["request_sent"] == false;
                        if !can_retry {
                            existing.clone()
                        } else {
                            let next_out = if *srv_busy.lock().unwrap() { "busy" } else { "accepted" };
                            let updated = make_receipt_from_post(&body, next_out);
                            map.insert(did.clone(), updated.clone());
                            updated
                        }
                    } else {
                        let next_out = if *srv_busy.lock().unwrap() { "busy" } else { "accepted" };
                        let created = make_receipt_from_post(&body, next_out);
                        map.insert(did.clone(), created.clone());
                        created
                    }
                };
                write_json_response(&mut sock, 200, &json!({ "ok": true, "delivery": receipt })).await;
            }
        }
    });

    let (root, _conn_file, engine) = build_codex_engine("codex-retry-e2e", port, 2_000, None);
    let principal = engine.config.principals[0].clone();
    let caller = default_caller();

    // Part A: Fresh delivery -> busy -> persists strict `kind="receipt"` -> retry sends `retry_failed_before_send: true` -> accepted
    let send_a = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "codex-partner-binding" },
            "dedupe_key": "retry-fresh-001",
            "delivery_policy": "when_idle",
            "text": "Fresh Codex busy retry test",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did_a = send_a["delivery"]["delivery_id"].as_str().unwrap().to_string();
    let target_key = send_a["delivery"]["target_key"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&did_a).unwrap().unwrap();
        assert_eq!(d["status"], "prepared");
        assert_eq!(d["evidence"]["outcome"], "busy");
        assert_eq!(d["evidence"]["delivery_id"], did_a);
        assert_eq!(d["evidence"]["target_key"], target_key);
        assert_eq!(d["evidence"]["evidence"]["kind"], "receipt");
        assert_eq!(d["evidence"]["evidence"]["operation"], "deliver");
        assert_eq!(d["evidence"]["evidence"]["request_sent"], false);
    }

    // Now Codex becomes idle; clear in-memory backoffs and run next pass
    *mode_busy.lock().unwrap() = false;
    engine.clear_delivery_backoff(&did_a);
    engine.clear_target_when_idle_backoff(&target_key);
    dispatch_pending_once(&engine).await;

    {
        let store = engine.lock_store();
        let d = store.get_delivery(&did_a).unwrap().unwrap();
        assert_eq!(d["status"], "accepted", "must transition to accepted via retry_failed_before_send: {d}");
    }
    {
        let bodies = post_bodies.lock().unwrap();
        assert_eq!(bodies.len(), 2);
        assert!(bodies[0].get("retry_failed_before_send").is_none(), "attempt 1 must omit retry flag");
        assert_eq!(bodies[1]["retry_failed_before_send"], true, "attempt 2 must set retry_failed_before_send: true");
    }

    // Part B: Legacy production row (`kind="transport"`, missing top-level `delivery_id`/`target_key`,
    // already cached as `busy` inside `:18631` ledger) self-heals cleanly in 2 hops WITHOUT relaxing rules!
    let send_b = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "codex-partner-binding" },
            "dedupe_key": "retry-legacy-002",
            "delivery_policy": "when_idle",
            "text": "Legacy stuck row self-heal test",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let mid_b = send_b["message"]["message_id"].as_str().unwrap().to_string();
    let did_b = send_b["delivery"]["delivery_id"].as_str().unwrap().to_string();

    // Seed `:18631` ledger with cached `busy(request_sent=false)` & DB with old Rust `kind="transport"` evidence
    let cached_legacy = json!({
        "delivery_id": did_b,
        "message_id": mid_b,
        "binding_generation": 3,
        "origin": {
            "kind": "agent",
            "machine_id": "synthetic-dev",
            "host": "antigravity",
            "surface": "desktop",
            "conversation_id": "synthetic-ag-caller-001"
        },
        "target": {
            "machine_id": "synthetic-dev",
            "host": "codex",
            "surface": "desktop",
            "conversation_id": "synthetic-codex-thread-001"
        },
        "text": "Legacy stuck row self-heal test",
        "delivery_policy": "when_idle",
        "message_visibility": "hidden",
        "thread_id": "synthetic-codex-thread-001",
        "outcome": "busy",
        "request_sent": false,
        "turn_id": Value::Null,
        "injection_method": Value::Null
    });
    ledger.lock().unwrap().insert(did_b.clone(), cached_legacy);
    {
        let mut store = engine.lock_store();
        let legacy_patch = json!({
            "status": "prepared",
            "attempt_count": 200,
            "updated_at": "2026-12-12T20:00:00.000Z",
            "error": { "code": "busy", "message": "Codex 对话繁忙" },
            "evidence": {
                "outcome": "busy",
                "retry_after_ms": 30000,
                "evidence": { "operation": "deliver", "kind": "transport", "request_sent": false }
            }
        });
        store.update_delivery(&did_b, &legacy_patch).unwrap();
    }

    // Hop 1: strict check sees `kind="transport"` -> MUST omit retry_failed_before_send -> receives cached busy -> upgrades DB evidence to `kind="receipt"`!
    engine.clear_target_when_idle_backoff(&target_key);
    dispatch_pending_once(&engine).await;
    {
        let bodies = post_bodies.lock().unwrap();
        let hop1 = bodies.last().unwrap();
        assert_eq!(hop1["delivery_id"], did_b);
        assert!(hop1.get("retry_failed_before_send").is_none(), "legacy transport evidence must NOT prematurely set retry flag");
        let store = engine.lock_store();
        let d = store.get_delivery(&did_b).unwrap().unwrap();
        assert_eq!(d["status"], "prepared");
        assert_eq!(d["evidence"]["evidence"]["kind"], "receipt");
        assert_eq!(d["evidence"]["delivery_id"], did_b);
    }

    // Hop 2: now DB holds verified `kind="receipt"` -> sends `retry_failed_before_send: true` -> accepted!
    engine.clear_delivery_backoff(&did_b);
    engine.clear_target_when_idle_backoff(&target_key);
    dispatch_pending_once(&engine).await;
    {
        let bodies = post_bodies.lock().unwrap();
        let hop2 = bodies.last().unwrap();
        assert_eq!(hop2["delivery_id"], did_b);
        assert_eq!(hop2["retry_failed_before_send"], true);
        let store = engine.lock_store();
        let d = store.get_delivery(&did_b).unwrap().unwrap();
        assert_eq!(d["status"], "accepted", "legacy row must auto-heal on hop 2: {d}");
    }

    srv.abort();

    // Part C: ProxyUnavailable (closed port) persists `kind="transport"` and NEVER enables retry_failed_before_send
    let closed_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed_probe.local_addr().unwrap().port();
    drop(closed_probe);
    let (root_c, conn_c, eng_c) = build_codex_engine("codex-refused-no-retry", closed_port, 350, None);
    let send_c = handle_send_message(
        &eng_c,
        &eng_c.config.principals[0],
        &caller,
        &json!({
            "target": { "binding_id": "codex-partner-binding" },
            "dedupe_key": "retry-refused-003",
            "delivery_policy": "when_idle",
            "text": "Refused must not set retry flag",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did_c = send_c["delivery"]["delivery_id"].as_str().unwrap().to_string();
    let tk_c = send_c["delivery"]["target_key"].as_str().unwrap().to_string();
    dispatch_pending_once(&eng_c).await;
    {
        let store = eng_c.lock_store();
        let d = store.get_delivery(&did_c).unwrap().unwrap();
        assert_eq!(d["status"], "prepared");
        assert_eq!(d["error"]["code"], "codex_proxy_unavailable");
        assert_eq!(d["evidence"]["evidence"]["kind"], "transport");
    }

    // Bring up a fresh listener and rotate connection_file
    let live_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let live_port = live_listener.local_addr().unwrap().port();
    fs::write(
        &conn_c,
        serde_json::to_string(&json!({
            "base_url": format!("http://127.0.0.1:{live_port}"),
            "token": "synthetic-codex-token-0123456789abcdef"
        }))
        .unwrap(),
    )
    .unwrap();
    let seen_retry = Arc::new(Mutex::new(None::<bool>));
    let seen_cl = Arc::clone(&seen_retry);
    let srv_c = tokio::spawn(async move {
        if let Ok((mut sock, _)) = live_listener.accept().await {
            let (_m, _p, raw) = read_full_http_request(&mut sock).await.unwrap();
            let body: Value = serde_json::from_slice(&raw).unwrap();
            *seen_cl.lock().unwrap() = Some(body.get("retry_failed_before_send").is_some());
            let rec = make_receipt_from_post(&body, "accepted");
            write_json_response(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
        }
    });
    eng_c.clear_delivery_backoff(&did_c);
    eng_c.clear_target_unavailable_backoff(&tk_c);
    eng_c.clear_target_when_idle_backoff(&tk_c);
    dispatch_pending_once(&eng_c).await;
    srv_c.await.unwrap();
    assert_eq!(*seen_retry.lock().unwrap(), Some(false), "connect refusal must NEVER send retry_failed_before_send");

    let _ = fs::remove_dir_all(&root);
    let _ = fs::remove_dir_all(&root_c);
}

#[tokio::test]
async fn codex_confirmed_busy_retry_rejects_all_incomplete_or_mismatched_evidence_mutations() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let received_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let bodies_srv = Arc::clone(&received_bodies);
    let srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            if let Ok((_m, _p, raw)) = read_full_http_request(&mut sock).await {
                let body: Value = serde_json::from_slice(&raw).unwrap();
                bodies_srv.lock().unwrap().push(body.clone());
                let rec = make_receipt_from_post(&body, "accepted");
                write_json_response(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
            }
        }
    });

    let (root, _conn, engine) = build_codex_engine("codex-retry-neg", port, 2_000, None);
    let principal = engine.config.principals[0].clone();
    let caller = default_caller();

    // Part 1: Direct full 18-mutation negative proof on `confirmed_codex_busy_retry`
    // (mirrors `test/codex-busy-retry.test.mjs:194-231` including immutable fields)
    let sample_send = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "codex-partner-binding" },
            "dedupe_key": "neg-base-sample",
            "delivery_policy": "when_idle",
            "text": "Base sample for 18 mutations",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let base_mid = sample_send["message"]["message_id"].as_str().unwrap().to_string();
    let base_did = sample_send["delivery"]["delivery_id"].as_str().unwrap().to_string();
    let base_tk = sample_send["delivery"]["target_key"].as_str().unwrap().to_string();
    let base_msg = engine.lock_store().get_message(&base_mid).unwrap().unwrap();
    let mut valid_del = engine.lock_store().get_delivery(&base_did).unwrap().unwrap();
    valid_del["evidence"] = json!({
        "outcome": "busy",
        "delivery_id": base_did,
        "target_key": base_tk,
        "evidence": {
            "operation": "deliver",
            "kind": "receipt",
            "request_sent": false
        }
    });
    assert!(
        confirmed_codex_busy_retry(&engine, &base_msg, &valid_del),
        "positive baseline must return true"
    );

    type StructMutator = (&'static str, Box<dyn Fn(&mut Value)>);
    let struct_mutations: Vec<StructMutator> = vec![
        ("missing_evidence_high_attempts", Box::new(|d| {
            d.as_object_mut().unwrap().remove("evidence");
            d["attempt_count"] = json!(100_000);
        })),
        ("outcome_unknown", Box::new(|d| { d["evidence"]["outcome"] = json!("unknown"); })),
        ("evidence_delivery_id_mismatch", Box::new(|d| { d["evidence"]["delivery_id"] = json!("synthetic-other-delivery"); })),
        ("evidence_target_key_mismatch", Box::new(|d| { d["evidence"]["target_key"] = json!("synthetic-other-target"); })),
        ("delivery_target_key_mismatch", Box::new(|d| { d["target_key"] = json!("synthetic-other-target"); })),
        ("delivery_message_id_mismatch", Box::new(|d| { d["message_id"] = json!("synthetic-other-message"); })),
        ("missing_target_snapshot", Box::new(|d| { d.as_object_mut().unwrap().remove("target_snapshot"); })),
        ("snapshot_binding_generation_mismatch", Box::new(|d| { d["target_snapshot"]["binding_generation"] = json!(99); })),
        ("snapshot_binding_id_mismatch", Box::new(|d| { d["target_snapshot"]["binding_id"] = json!("synthetic-other-binding"); })),
        ("snapshot_adapter_mismatch", Box::new(|d| { d["target_snapshot"]["adapter_id"] = json!("synthetic-other-adapter"); })),
        ("status_accepted", Box::new(|d| { d["status"] = json!("accepted"); })),
        ("status_unknown", Box::new(|d| { d["status"] = json!("unknown"); })),
        ("operation_resolve", Box::new(|d| { d["evidence"]["evidence"]["operation"] = json!("resolve"); })),
        ("kind_query", Box::new(|d| { d["evidence"]["evidence"]["kind"] = json!("query"); })),
        ("kind_transport", Box::new(|d| { d["evidence"]["evidence"]["kind"] = json!("transport"); })),
        ("missing_request_sent", Box::new(|d| { d["evidence"]["evidence"].as_object_mut().unwrap().remove("request_sent"); })),
        ("null_request_sent", Box::new(|d| { d["evidence"]["evidence"]["request_sent"] = Value::Null; })),
        ("true_request_sent", Box::new(|d| { d["evidence"]["evidence"]["request_sent"] = json!(true); })),
        ("string_false_request_sent", Box::new(|d| { d["evidence"]["evidence"]["request_sent"] = json!("false"); })),
    ];
    for (label, mutate) in &struct_mutations {
        let mut mutated = valid_del.clone();
        mutate(&mut mutated);
        assert!(
            !confirmed_codex_busy_retry(&engine, &base_msg, &mutated),
            "mutation `{label}` MUST be rejected by confirmed_codex_busy_retry"
        );
    }
    // Drain the base sample cleanly
    dispatch_pending_once(&engine).await;

    // Part 2: End-to-end HTTP POST verification for all DB-patchable evidence mutations
    type EvMutator = (&'static str, Box<dyn Fn(&mut Value)>);
    let ev_mutations: Vec<EvMutator> = vec![
        ("null_evidence_high_attempts", Box::new(|ev| { *ev = Value::Null; })),
        ("outcome_unknown", Box::new(|ev| { ev["outcome"] = json!("unknown"); })),
        ("evidence_delivery_id_mismatch", Box::new(|ev| { ev["delivery_id"] = json!("synthetic-other-delivery"); })),
        ("evidence_target_key_mismatch", Box::new(|ev| { ev["target_key"] = json!("synthetic-other-target"); })),
        ("operation_resolve", Box::new(|ev| { ev["evidence"]["operation"] = json!("resolve"); })),
        ("kind_query", Box::new(|ev| { ev["evidence"]["kind"] = json!("query"); })),
        ("kind_transport", Box::new(|ev| { ev["evidence"]["kind"] = json!("transport"); })),
        ("missing_request_sent", Box::new(|ev| { ev["evidence"].as_object_mut().unwrap().remove("request_sent"); })),
        ("null_request_sent", Box::new(|ev| { ev["evidence"]["request_sent"] = Value::Null; })),
        ("true_request_sent", Box::new(|ev| { ev["evidence"]["request_sent"] = json!(true); })),
        ("string_false_request_sent", Box::new(|ev| { ev["evidence"]["request_sent"] = json!("false"); })),
    ];

    for (idx, (label, mutate)) in ev_mutations.iter().enumerate() {
        let send = handle_send_message(
            &engine,
            &principal,
            &caller,
            &json!({
                "target": { "binding_id": "codex-partner-binding" },
                "dedupe_key": format!("neg-e2e-{idx}-{label}"),
                "delivery_policy": "when_idle",
                "text": format!("Negative E2E case {label}"),
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        let did = send["delivery"]["delivery_id"].as_str().unwrap().to_string();
        let tk = send["delivery"]["target_key"].as_str().unwrap().to_string();
        let mut ev = json!({
            "outcome": "busy",
            "delivery_id": did,
            "target_key": tk,
            "evidence": {
                "operation": "deliver",
                "kind": "receipt",
                "request_sent": false
            }
        });
        mutate(&mut ev);
        {
            let mut store = engine.lock_store();
            let patch = json!({
                "attempt_count": 100_000,
                "updated_at": "2026-12-12T20:00:00.000Z",
                "evidence": ev,
            });
            store.update_delivery(&did, &patch).unwrap();
        }
        let before_len = received_bodies.lock().unwrap().len();
        engine.clear_target_when_idle_backoff(&tk);
        dispatch_pending_once(&engine).await;
        let bodies = received_bodies.lock().unwrap();
        assert_eq!(bodies.len(), before_len + 1, "case {label} should have sent 1 POST");
        assert!(
            bodies.last().unwrap().get("retry_failed_before_send").is_none(),
            "negative mutation `{label}` MUST NEVER enable retry_failed_before_send! body={}",
            bodies.last().unwrap()
        );
    }

    srv.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn codex_unknown_reconciler_handles_accepted_busy_failed_and_fail_closed_404_and_mismatch() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();

    let ledger: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let get_paths: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let post_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));

    let srv_ledger = Arc::clone(&ledger);
    let srv_gets = Arc::clone(&get_paths);
    let srv_posts = Arc::clone(&post_bodies);
    let srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let Ok((method, path, raw)) = read_full_http_request(&mut sock).await else {
                continue;
            };
            if method == "GET" && path.starts_with("/v1/communication/deliveries/") {
                srv_gets.lock().unwrap().push(path.clone());
                let raw_id = path
                    .trim_start_matches("/v1/communication/deliveries/")
                    .split('?')
                    .next()
                    .unwrap_or("");
                let entry = srv_ledger.lock().unwrap().get(raw_id).cloned();
                match entry {
                    Some(rec) => {
                        write_json_response(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
                    }
                    None => {
                        write_json_response(
                            &mut sock,
                            404,
                            &json!({ "ok": false, "error": { "code": "delivery_not_found" } }),
                        )
                        .await;
                    }
                }
            } else if method == "POST" && path == "/v1/communication/deliveries" {
                let body: Value = serde_json::from_slice(&raw).unwrap();
                srv_posts.lock().unwrap().push(body.clone());
                let rec = make_receipt_from_post(&body, "accepted");
                write_json_response(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
            }
        }
    });

    let (root, _conn, engine) = build_codex_engine("codex-reconcile", port, 2_000, None);
    let sent_relay = Arc::new(Mutex::new(Vec::new()));
    engine.attach_relay_bridge(Arc::new(MockRelayRecorder {
        sent: Arc::clone(&sent_relay),
    }));
    let principal = engine.config.principals[0].clone();
    let caller = default_caller();

    let stage_unknown = |dedupe: &str, text: &str, visibility: &str| {
        let eng = Arc::clone(&engine);
        let p = principal.clone();
        let c = caller.clone();
        let d = dedupe.to_string();
        let t = text.to_string();
        let v = visibility.to_string();
        async move {
            let res = handle_send_message(
                &eng,
                &p,
                &c,
                &json!({
                    "target": { "binding_id": "codex-partner-binding" },
                    "dedupe_key": d,
                    "delivery_policy": "when_idle",
                    "message_visibility": v,
                    "text": t,
                    "reply_required": false
                }),
            )
            .await
            .unwrap();
            let mid = res["message"]["message_id"].as_str().unwrap().to_string();
            let did = res["delivery"]["delivery_id"].as_str().unwrap().to_string();
            {
                let mut store = eng.lock_store();
                let patch = json!({
                    "status": "unknown",
                    "attempt_count": 1,
                    "updated_at": "2026-12-12T20:31:12.683Z",
                    "error": { "code": "adapter_error", "message": "codex_control_unconfirmed: timeout" }
                });
                store.commit_delivery_transition(&did, "prepared", 0, &patch, Some("unknown")).unwrap();
            }
            (mid, did)
        }
    };

    // Stage `mid_acc` as a true `relay_inbound: true` message so reconciler also emits cross-machine `delivery_ack`!
    let mid_acc = Uuid::new_v4().to_string();
    let did_acc = Uuid::new_v4().to_string();
    let target_ident = StoreIdentity {
        machine_id: "synthetic-dev".to_string(),
        host: "codex".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "synthetic-codex-thread-001".to_string(),
    };
    let target_key_str = identity_key(&target_ident).unwrap();
    let source_key_str = identity_key(&caller).unwrap();
    {
        let mut store = engine.lock_store();
        let now_utc = chrono::Utc::now();
        let created_at = now_utc.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let expires_at = (now_utc + chrono::Duration::hours(48))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let msg_rec = json!({
            "message_id": mid_acc,
            "source_key": source_key_str,
            "target_key": target_key_str,
            "dedupe_key": "rec-accepted-relay-inbound",
            "payload_hash": "synthetic-hash-rec-accepted",
            "principal_id": "relay-peer:synthetic-dev:message",
            "source_identity_version": 2,
            "relay_inbound": true,
            "relay_request_id": "req-origin-001",
            "envelope": {
                "caller": caller,
                "origin": { "kind": "agent_message", "channel": "remote_relay", "source_ref": "crly_origin_001" },
                "target": target_ident,
                "dedupe_key": "rec-accepted-relay-inbound",
                "text": "Accepted on proxy",
                "attachment_refs": [],
                "delivery_policy": "when_idle",
                "message_visibility": "hidden",
                "reply_required": false,
                "expires_at": expires_at,
                "in_reply_to": Value::Null,
                "origin_receipt_binding": Value::Null
            },
            "created_at": created_at,
            "delivery_status": "prepared"
        });
        let del_rec = json!({
            "delivery_id": did_acc,
            "message_id": mid_acc,
            "target_key": target_key_str,
            "target_snapshot": {
                "machine_id": "synthetic-dev",
                "host": "codex",
                "surface": "desktop",
                "conversation_id": "synthetic-codex-thread-001",
                "binding_id": "codex-partner-binding",
                "binding_generation": 3,
                "adapter_id": "codex-local-control"
            },
            "status": "prepared",
            "attempt_count": 0,
            "created_at": created_at,
            "updated_at": created_at
        });
        store.stage_message(&msg_rec, &del_rec).unwrap();
        store
            .bind_relay_inbound(&RelayAckRoute {
                local_message_id: mid_acc.clone(),
                from_machine: "synthetic-dev".to_string(),
                origin_relay_id: "crly_origin_001".to_string(),
                origin_message_id: "orig-msg-001".to_string(),
                target_key: target_key_str.clone(),
                reply_relay_key: "synthetic-relay-key".to_string(),
                reply_group_id: "synthetic-group".to_string(),
                reply_route_generation: 1,
            })
            .unwrap();
        let unk_patch = json!({
            "status": "unknown",
            "attempt_count": 1,
            "updated_at": created_at,
            "error": { "code": "adapter_error", "message": "codex_control_unconfirmed: timeout" }
        });
        store
            .commit_delivery_transition(&did_acc, "prepared", 0, &unk_patch, Some("unknown"))
            .unwrap();
    }

    let (mid_busy, did_busy) = stage_unknown("rec-busy", "Busy unsent on proxy", "hidden").await;
    let (mid_fail, did_fail) = stage_unknown("rec-failed", "Failed before send", "hidden").await;
    let (mid_404, did_404) = stage_unknown("rec-404", "Never reached proxy", "hidden").await;
    let (mid_tamper, did_tamper) = stage_unknown("rec-tamper", "Tampered visibility", "hidden").await;

    let base_rec = |mid: &str, did: &str, outcome: &str, vis: &str| {
        json!({
            "delivery_id": did,
            "message_id": mid,
            "binding_generation": 3,
            "origin": {
                "kind": "agent",
                "machine_id": "synthetic-dev",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "synthetic-ag-caller-001"
            },
            "target": {
                "machine_id": "synthetic-dev",
                "host": "codex",
                "surface": "desktop",
                "conversation_id": "synthetic-codex-thread-001"
            },
            "thread_id": "synthetic-codex-thread-001",
            "message_visibility": vis,
            "outcome": outcome,
            "request_sent": outcome == "accepted",
            "turn_id": if outcome == "accepted" { json!("turn_reconciled_99") } else { Value::Null },
            "injection_method": if outcome == "accepted" { json!("turn/start") } else { Value::Null }
        })
    };
    {
        let mut map = ledger.lock().unwrap();
        map.insert(did_acc.clone(), base_rec(&mid_acc, &did_acc, "accepted", "hidden"));
        map.insert(did_busy.clone(), base_rec(&mid_busy, &did_busy, "busy", "hidden"));
        map.insert(did_fail.clone(), base_rec(&mid_fail, &did_fail, "failed_before_send", "hidden"));
        // Tampered: visibility flipped from hidden -> visible
        map.insert(did_tamper.clone(), base_rec(&mid_tamper, &did_tamper, "accepted", "visible"));
    }

    let resolved = reconcile_unknown_codex_deliveries_once(&engine).await;
    assert_eq!(resolved, 3, "exact 3 rows (accepted, busy, failed_before_send) should settle");
    assert_eq!(get_paths.lock().unwrap().len(), 5);
    // Verify required scoped query params match `:18631` `lookup()` contract
    for p in get_paths.lock().unwrap().iter() {
        assert!(p.contains("source_host=antigravity"), "missing source_host: {p}");
        assert!(p.contains("source_conversation_id=synthetic-ag-caller-001"), "missing source_cid: {p}");
        assert!(p.contains("source_machine_id=synthetic-dev"), "missing source_machine_id: {p}");
        assert!(p.contains("source_surface=desktop"), "missing source_surface: {p}");
        assert!(p.contains("target_host=codex"), "missing target_host: {p}");
        assert!(p.contains("target_machine_id=synthetic-dev"), "missing target_machine_id: {p}");
        assert!(p.contains("target_surface=desktop"), "missing target_surface: {p}");
        assert!(p.contains("target_conversation_id=synthetic-codex-thread-001"), "missing target_cid: {p}");
        assert!(p.contains("binding_generation=3"), "missing binding_generation: {p}");
    }

    // Give spawned relay_ack task a brief tick
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(sent_relay.lock().unwrap().len(), 1, "reconciled relay_inbound accepted must emit delivery_ack");
    assert_eq!(sent_relay.lock().unwrap()[0].op, "delivery_ack");

    {
        let store = engine.lock_store();
        let d_acc = store.get_delivery(&did_acc).unwrap().unwrap();
        assert_eq!(d_acc["status"], "accepted");
        assert!(d_acc["error"].is_null());
        assert_eq!(d_acc["evidence"]["evidence"]["operation"], "query");
        assert_eq!(d_acc["evidence"]["evidence"]["kind"], "receipt");
        assert_eq!(d_acc["evidence"]["turn_id"], "turn_reconciled_99");

        let d_busy = store.get_delivery(&did_busy).unwrap().unwrap();
        assert_eq!(d_busy["status"], "prepared");
        assert_eq!(d_busy["evidence"]["outcome"], "busy");
        assert_eq!(d_busy["evidence"]["evidence"]["operation"], "query");
        assert_eq!(d_busy["evidence"]["evidence"]["kind"], "receipt");
        assert_eq!(d_busy["evidence"]["evidence"]["request_sent"], false);

        let d_fail = store.get_delivery(&did_fail).unwrap().unwrap();
        assert_eq!(d_fail["status"], "failed_before_send");

        // Fail-closed negative cases MUST remain `unknown`
        assert_eq!(store.get_delivery(&did_404).unwrap().unwrap()["status"], "unknown");
        assert_eq!(store.get_delivery(&did_tamper).unwrap().unwrap()["status"], "unknown");
        assert_eq!(store.get_message(&mid_404).unwrap().unwrap()["delivery_status"], "unknown");
        assert_eq!(store.get_message(&mid_tamper).unwrap().unwrap()["delivery_status"], "unknown");
    }

    // Now dispatch the recovered `busy` row: MUST carry `retry_failed_before_send: true` and become accepted!
    dispatch_pending_once(&engine).await;
    {
        let posts = post_bodies.lock().unwrap();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0]["delivery_id"], did_busy);
        assert_eq!(posts[0]["retry_failed_before_send"], true);
        let d_busy = engine.lock_store().get_delivery(&did_busy).unwrap().unwrap();
        assert_eq!(d_busy["status"], "accepted");
        let m_busy = engine.lock_store().get_message(&mid_busy).unwrap().unwrap();
        assert_eq!(m_busy["delivery_status"], "accepted");
    }

    // Immediate second reconciliation pass MUST respect 300s / exponential backoff (0 extra GETs!)
    let resolved2 = reconcile_unknown_codex_deliveries_once(&engine).await;
    assert_eq!(resolved2, 0);
    assert_eq!(get_paths.lock().unwrap().len(), 5, "backoff must suppress immediate re-query");

    srv.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn codex_timeout_defaults_to_30s_in_production_and_preserves_short_test_and_explicit_override() {
    let (r1, conn1, eng_prod) = build_codex_engine("codex-to-prod", 18631, 20_000, None);
    let c1 = eng_prod.get_codex_client("codex-local-control").unwrap();
    assert_eq!(c1.timeout_ms(), 30_000, "production 20s delivery_timeout_ms must default Codex to 30s");

    // Hot-reload after token rotation MUST retain 30s timeout!
    fs::write(
        &conn1,
        serde_json::to_string(&json!({
            "base_url": "http://127.0.0.1:18632",
            "token": "synthetic-codex-token-rotated-9999999999"
        }))
        .unwrap(),
    )
    .unwrap();
    let c1_reloaded = eng_prod
        .reload_codex_client_if_changed(Some("codex-local-control"), Some(c1.as_ref()))
        .unwrap();
    assert_eq!(c1_reloaded.timeout_ms(), 30_000, "reloaded Codex client must retain 30s timeout");

    let (r2, _conn2, eng_short) = build_codex_engine("codex-to-short", 18631, 500, None);
    assert_eq!(eng_short.get_codex_client("codex-local-control").unwrap().timeout_ms(), 500);

    let (r3, _conn3, eng_ov) = build_codex_engine("codex-to-override", 18631, 20_000, Some(45_000));
    assert_eq!(eng_ov.get_codex_client("codex-local-control").unwrap().timeout_ms(), 45_000);

    let _ = fs::remove_dir_all(&r1);
    let _ = fs::remove_dir_all(&r2);
    let _ = fs::remove_dir_all(&r3);
}

#[tokio::test]
async fn when_idle_shared_backoff_throttles_sibling_when_idle_without_blocking_next_model_boundary() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen_policies: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_srv = Arc::clone(&seen_policies);

    let srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            if let Ok((_m, _p, raw)) = read_full_http_request(&mut sock).await {
                let body: Value = serde_json::from_slice(&raw).unwrap();
                let did = body["delivery_id"].as_str().unwrap().to_string();
                let pol = body["delivery_policy"].as_str().unwrap().to_string();
                seen_srv.lock().unwrap().push((did, pol.clone()));
                // Busy thread: `when_idle` returns busy, while `next_model_boundary` (turn/steer) succeeds immediately!
                let out = if pol == "when_idle" { "busy" } else { "accepted" };
                let rec = make_receipt_from_post(&body, out);
                write_json_response(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
            }
        }
    });

    let (root, _conn, engine) = build_codex_engine("codex-when-idle-throttle", port, 2_000, None);
    let principal = engine.config.principals[0].clone();
    let caller = default_caller();

    let mut idle_dids = Vec::new();
    for i in 0..3 {
        let res = handle_send_message(
            &engine,
            &principal,
            &caller,
            &json!({
                "target": { "binding_id": "codex-partner-binding" },
                "dedupe_key": format!("idle-{i}"),
                "delivery_policy": "when_idle",
                "text": format!("Idle message {i}"),
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        idle_dids.push(res["delivery"]["delivery_id"].as_str().unwrap().to_string());
    }
    let urgent_1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "codex-partner-binding" },
            "dedupe_key": "urgent-1",
            "delivery_policy": "next_model_boundary",
            "text": "Urgent steer #1",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did_u1 = urgent_1["delivery"]["delivery_id"].as_str().unwrap().to_string();

    // Pass 1: ONLY 1 `when_idle` probe + 1 `next_model_boundary` send (the other 2 `when_idle` MUST be skipped!)
    dispatch_pending_once(&engine).await;
    {
        let seen = seen_policies.lock().unwrap();
        let idle_hits = seen.iter().filter(|(_, p)| p == "when_idle").count();
        let urgent_hits = seen.iter().filter(|(_, p)| p == "next_model_boundary").count();
        assert_eq!(idle_hits, 1, "only 1 when_idle probe allowed before shared throttle kicks in: {seen:?}");
        assert_eq!(urgent_hits, 1, "next_model_boundary MUST NOT be blocked by when_idle busy: {seen:?}");
        assert_eq!(engine.lock_store().get_delivery(&did_u1).unwrap().unwrap()["status"], "accepted");
    }

    // Clear per-delivery backoff on idle rows (leaving shared target_when_idle_backoff active),
    // enqueue a second urgent message, and run pass 2:
    // -> all 3 `when_idle` rows MUST STILL be throttled (0 extra probes!), while urgent #2 delivers immediately!
    for d in &idle_dids {
        engine.clear_delivery_backoff(d);
    }
    let urgent_2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "codex-partner-binding" },
            "dedupe_key": "urgent-2",
            "delivery_policy": "next_model_boundary",
            "text": "Urgent steer #2",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did_u2 = urgent_2["delivery"]["delivery_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;
    {
        let seen = seen_policies.lock().unwrap();
        let idle_hits = seen.iter().filter(|(_, p)| p == "when_idle").count();
        let urgent_hits = seen.iter().filter(|(_, p)| p == "next_model_boundary").count();
        assert_eq!(idle_hits, 1, "shared when_idle backoff MUST remain active even after urgent accepted: {seen:?}");
        assert_eq!(urgent_hits, 2, "urgent #2 MUST deliver immediately while when_idle is throttled: {seen:?}");
        assert_eq!(engine.lock_store().get_delivery(&did_u2).unwrap().unwrap()["status"], "accepted");
    }

    srv.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn repeated_busy_retries_do_not_flood_message_events() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let call_counter = Arc::new(AtomicUsize::new(0));
    let cnt_srv = Arc::clone(&call_counter);
    let srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            if let Ok((_m, _p, raw)) = read_full_http_request(&mut sock).await {
                let body: Value = serde_json::from_slice(&raw).unwrap();
                let n = cnt_srv.fetch_add(1, Ordering::SeqCst) + 1;
                let out = if n <= 10 { "busy" } else { "accepted" };
                let rec = make_receipt_from_post(&body, out);
                write_json_response(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
            }
        }
    });

    let (root, _conn, engine) = build_codex_engine("codex-no-event-flood", port, 2_000, None);
    let send = handle_send_message(
        &engine,
        &engine.config.principals[0],
        &default_caller(),
        &json!({
            "target": { "binding_id": "codex-partner-binding" },
            "dedupe_key": "no-flood-001",
            "delivery_policy": "when_idle",
            "text": "Repeated busy must not flood message_events",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let mid = send["message"]["message_id"].as_str().unwrap().to_string();
    let did = send["delivery"]["delivery_id"].as_str().unwrap().to_string();
    let tk = send["delivery"]["target_key"].as_str().unwrap().to_string();

    for _ in 0..11 {
        engine.clear_delivery_backoff(&did);
        engine.clear_target_when_idle_backoff(&tk);
        dispatch_pending_once(&engine).await;
    }

    let store = engine.lock_store();
    let d = store.get_delivery(&did).unwrap().unwrap();
    assert_eq!(d["status"], "accepted");
    assert_eq!(d["attempt_count"], 11);
    let page = store.message_event_page(&mid, None, WaitFor::Any, 100).unwrap();
    // Expect ONLY: message_created + 1st dispatching + 1st prepared(busy) + final accepted = 4 rows
    // (NOT 1 + 2*10 + 2 = 23 rows!)
    assert_eq!(
        page.events.len(),
        4,
        "repeated identical busy retries must not flood message_events; got: {:?}",
        page.events
    );

    srv.abort();
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn slow_sqlite_lock_does_not_starve_tokio_async_io_reactor() {
    // Deliberately use ONLY 2 Tokio worker threads so any direct `std::sync::Mutex::lock()`
    // on async workers would immediately starve ALL workers and cause the loopback HTTP call to time out!
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();

    rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let _ = read_full_http_request(&mut sock).await;
                write_json_response(&mut sock, 200, &json!({ "ok": true, "fast": true })).await;
            }
        });

        let (root, _conn, engine) = build_codex_engine("codex-no-reactor-starve", port, 300, None);
        let client = engine.get_codex_client("codex-local-control").unwrap();

        // Spawn 8 concurrent `with_store` callers, with the first holding the SQLite lock for 700ms
        // (simulating a heavy WAL checkpoint under concurrent disk copy).
        let (locked_tx, locked_rx) = tokio::sync::oneshot::channel::<()>();
        let eng_slow = Arc::clone(&engine);
        let slow_task = tokio::spawn(async move {
            eng_slow
                .with_store(move |_store| {
                    let _ = locked_tx.send(());
                    std::thread::sleep(Duration::from_millis(700));
                })
                .await;
        });
        locked_rx.await.unwrap();

        let mut queued = Vec::new();
        for i in 0..4 {
            let e = Arc::clone(&engine);
            let p = engine.config.principals[0].clone();
            let c = default_caller();
            queued.push(tokio::spawn(async move {
                let _ = handle_resolve_target(
                    &e,
                    &p,
                    &c,
                    &json!({ "target": { "binding_id": "codex-partner-binding" } }),
                )
                .await;
                let _ = handle_get_status(
                    &e,
                    &p,
                    &c,
                    &json!({ "binding_id": "codex-partner-binding" }),
                )
                .await;
                let _ = handle_send_message(
                    &e,
                    &p,
                    &c,
                    &json!({
                        "target": { "binding_id": "codex-partner-binding" },
                        "dedupe_key": format!("starve-check-{i}"),
                        "text": format!("Slow SQLite check {i}"),
                        "reply_required": false
                    }),
                )
                .await;
            }));
        }
        // Let queued MCP handlers enter `with_store`
        tokio::time::sleep(Duration::from_millis(40)).await;

        // Despite 4 concurrent real MCP handlers (resolve/status/send) + a 700ms SQLite lock stall
        // on a 2-worker runtime, the async loopback HTTP request (300ms timeout!) MUST finish in < 250ms!
        let start = Instant::now();
        let resp = client
            .request_json(http::Method::POST, "/v1/communication/deliveries", Some(&json!({})), false)
            .await
            .expect("HTTP request MUST NOT time out while SQLite is stalled");
        let elapsed = start.elapsed();
        assert_eq!(resp["fast"], true);
        assert!(
            elapsed < Duration::from_millis(250),
            "Tokio async I/O reactor was stalled during SQLite lock! elapsed={elapsed:?}"
        );

        slow_task.await.unwrap();
        for t in queued {
            t.await.unwrap();
        }
        srv.abort();
        let _ = fs::remove_dir_all(&root);
    });
}

#[tokio::test]
async fn codex_human_message_and_401_reload_and_fail_closed_missing_fields() {
    let old_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let old_port = old_listener.local_addr().unwrap().port();
    let new_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let new_port = new_listener.local_addr().unwrap().port();

    // Old server rejects everything with HTTP 401 (simulating token rotation during proxy restart)
    let old_hits = Arc::new(AtomicUsize::new(0));
    let old_hits_srv = Arc::clone(&old_hits);
    let old_srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = old_listener.accept().await {
            if read_full_http_request(&mut sock).await.is_ok() {
                old_hits_srv.fetch_add(1, Ordering::SeqCst);
                write_json_response(
                    &mut sock,
                    401,
                    &json!({ "ok": false, "error": { "code": "unauthorized" } }),
                )
                .await;
            }
        }
    });

    // New server enforces new token, supports both POST and GET, and can return stripped receipts for negative tests
    let new_token = "synthetic-codex-rotated-token-9876543210";
    let strip_mode: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let ledger: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
    let get_paths: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    let srv_strip = Arc::clone(&strip_mode);
    let srv_ledger = Arc::clone(&ledger);
    let srv_gets = Arc::clone(&get_paths);
    let new_srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = new_listener.accept().await {
            let Ok((method, path, raw)) = read_full_http_request(&mut sock).await else {
                continue;
            };
            if method == "POST" && path == "/v1/communication/deliveries" {
                let body: Value = serde_json::from_slice(&raw).unwrap();
                let mut rec = make_receipt_from_post(&body, "accepted");
                let did = body["delivery_id"].as_str().unwrap().to_string();
                srv_ledger.lock().unwrap().insert(did, rec.clone());
                if let Some(ref field) = *srv_strip.lock().unwrap() {
                    if let Some(obj) = rec.as_object_mut() {
                        obj.remove(field);
                    }
                }
                write_json_response(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
            } else if method == "GET" && path.starts_with("/v1/communication/deliveries/") {
                srv_gets.lock().unwrap().push(path.clone());
                let raw_id = path
                    .trim_start_matches("/v1/communication/deliveries/")
                    .split('?')
                    .next()
                    .unwrap_or("");
                let entry = srv_ledger.lock().unwrap().get(raw_id).cloned();
                match entry {
                    Some(rec) => {
                        write_json_response(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
                    }
                    None => {
                        write_json_response(
                            &mut sock,
                            404,
                            &json!({ "ok": false, "error": { "code": "delivery_not_found" } }),
                        )
                        .await;
                    }
                }
            }
        }
    });

    let (root, conn_file, engine) = build_codex_engine("codex-human-401-fc", old_port, 2_000, None);
    let principal = engine.config.principals[0].clone();
    let human_caller = StoreIdentity {
        machine_id: "synthetic-dev".to_string(),
        host: "catlink".to_string(),
        surface: "bridge".to_string(),
        conversation_id: "owner-catlink".to_string(),
    };

    // Rotate connection_file on disk BEFORE dispatch so first POST hits old 401 -> hot reloads to new_port!
    fs::write(
        &conn_file,
        serde_json::to_string(&json!({
            "base_url": format!("http://127.0.0.1:{new_port}"),
            "token": new_token,
            "relay": {
                "host": "codex",
                "conversation_id": "synthetic-relay-core"
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // 1) Human `catlink` message POST across 401 hot-reload -> succeeds with full strict human verification!
    let human_send = handle_send_message(
        &engine,
        &principal,
        &human_caller,
        &json!({
            "target": { "binding_id": "codex-partner-binding" },
            "origin": {
                "kind": "human_message",
                "channel": "catlink",
                "source_ref": "owner-catlink"
            },
            "dedupe_key": "human-catlink-401-001",
            "delivery_policy": "next_model_boundary",
            "message_visibility": "visible",
            "text": "Hello from synthetic CatLink owner",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let did_h = human_send["delivery"]["delivery_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    assert_eq!(old_hits.load(Ordering::SeqCst), 1, "should have hit old 401 once before reloading");
    {
        let d = engine.lock_store().get_delivery(&did_h).unwrap().unwrap();
        assert_eq!(d["status"], "accepted", "human catlink message must succeed after 401 reload: {d}");
    }

    // 2) Human `catlink` unknown GET reconciliation: query MUST use relay source WITHOUT source_machine_id/source_surface!
    let human_unk = handle_send_message(
        &engine,
        &principal,
        &human_caller,
        &json!({
            "target": { "binding_id": "codex-partner-binding" },
            "origin": {
                "kind": "human_message",
                "channel": "catlink",
                "source_ref": "owner-catlink"
            },
            "dedupe_key": "human-catlink-get-002",
            "delivery_policy": "next_model_boundary",
            "message_visibility": "visible",
            "text": "Human GET reconcile check",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let mid_hu = human_unk["message"]["message_id"].as_str().unwrap().to_string();
    let did_hu = human_unk["delivery"]["delivery_id"].as_str().unwrap().to_string();
    {
        let mut store = engine.lock_store();
        let unk_patch = json!({
            "status": "unknown",
            "attempt_count": 1,
            "updated_at": "2026-12-12T20:31:12.683Z",
            "error": { "code": "adapter_error", "message": "timeout" }
        });
        store.commit_delivery_transition(&did_hu, "prepared", 0, &unk_patch, Some("unknown")).unwrap();
    }
    ledger.lock().unwrap().insert(
        did_hu.clone(),
        json!({
            "delivery_id": did_hu,
            "message_id": mid_hu,
            "binding_generation": 3,
            "origin": { "kind": "human_message", "channel": "catlink", "source_ref": "owner-catlink" },
            "relay": { "host": "codex", "conversation_id": "synthetic-relay-core" },
            "catlink_source": {
                "provider": "catlink_owner",
                "machine_id": "synthetic-dev",
                "host": "catlink",
                "surface": "bridge",
                "conversation_id": "owner-catlink"
            },
            "target": {
                "machine_id": "synthetic-dev",
                "host": "codex",
                "surface": "desktop",
                "conversation_id": "synthetic-codex-thread-001"
            },
            "thread_id": "synthetic-codex-thread-001",
            "text": "Human GET reconcile check",
            "delivery_policy": "next_model_boundary",
            "message_visibility": "visible",
            "outcome": "accepted",
            "request_sent": true,
            "turn_id": "turn_human_reconciled",
            "injection_method": "turn/start"
        }),
    );
    let resolved_hu = reconcile_unknown_codex_deliveries_once(&engine).await;
    assert_eq!(resolved_hu, 1, "human catlink unknown must reconcile cleanly to accepted");
    {
        let paths = get_paths.lock().unwrap();
        assert_eq!(paths.len(), 1);
        assert!(paths[0].contains("source_host=codex"), "human GET must use relay host: {}", paths[0]);
        assert!(paths[0].contains("source_conversation_id=synthetic-relay-core"), "human GET must use relay cid: {}", paths[0]);
        assert!(!paths[0].contains("source_machine_id="), "unscoped relay must NOT emit source_machine_id: {}", paths[0]);
        assert_eq!(engine.lock_store().get_delivery(&did_hu).unwrap().unwrap()["status"], "accepted");
    }

    // 3) Fail-closed missing mandatory receipt fields (P0-1 regression proof!)
    for missing_field in ["origin", "target", "binding_generation", "message_visibility", "catlink_source"] {
        *strip_mode.lock().unwrap() = Some(missing_field.to_string());
        let send_fc = handle_send_message(
            &engine,
            &principal,
            &human_caller,
            &json!({
                "target": { "binding_id": "codex-partner-binding" },
                "origin": {
                    "kind": "human_message",
                    "channel": "catlink",
                    "source_ref": "owner-catlink"
                },
                "dedupe_key": format!("fc-missing-{missing_field}"),
                "delivery_policy": "next_model_boundary",
                "message_visibility": "visible",
                "text": format!("Fail-closed test missing {missing_field}"),
                "reply_required": false
            }),
        )
        .await
        .unwrap();
        let did_fc = send_fc["delivery"]["delivery_id"].as_str().unwrap().to_string();
        dispatch_pending_once(&engine).await;
        let d_fc = engine.lock_store().get_delivery(&did_fc).unwrap().unwrap();
        assert_eq!(
            d_fc["status"], "unknown",
            "receipt missing mandatory `{missing_field}` MUST fail closed to unknown, got: {d_fc}"
        );
    }

    old_srv.abort();
    new_srv.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn repeated_busy_records_error_code_transitions_and_dynamic_binding_rotation_blocks_retry() {
    // Part A: Error code transition (`codex_proxy_unavailable` -> `busy` -> `busy` -> `accepted`)
    // MUST record an event when error code changes, suppress identical `busy`, and record final `accepted`.
    let closed_probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed_probe.local_addr().unwrap().port();
    drop(closed_probe);

    let (root, conn_file, engine) = build_codex_engine("codex-err-trans", closed_port, 300, None);
    let send = handle_send_message(
        &engine,
        &engine.config.principals[0],
        &default_caller(),
        &json!({
            "target": { "binding_id": "codex-partner-binding" },
            "dedupe_key": "err-trans-001",
            "delivery_policy": "when_idle",
            "text": "Error transition event check",
            "reply_required": false
        }),
    )
    .await
    .unwrap();
    let mid = send["message"]["message_id"].as_str().unwrap().to_string();
    let did = send["delivery"]["delivery_id"].as_str().unwrap().to_string();
    let tk = send["delivery"]["target_key"].as_str().unwrap().to_string();

    // Attempt 1: closed port -> `codex_proxy_unavailable` (writes dispatching + prepared/unavailable)
    dispatch_pending_once(&engine).await;
    // Bring up live server returning `busy` twice then `accepted`
    let live_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let live_port = live_listener.local_addr().unwrap().port();
    fs::write(
        &conn_file,
        serde_json::to_string(&json!({
            "base_url": format!("http://127.0.0.1:{live_port}"),
            "token": "synthetic-codex-token-0123456789abcdef"
        }))
        .unwrap(),
    )
    .unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_srv = Arc::clone(&hits);
    let srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = live_listener.accept().await {
            if let Ok((_m, _p, raw)) = read_full_http_request(&mut sock).await {
                let body: Value = serde_json::from_slice(&raw).unwrap();
                let n = hits_srv.fetch_add(1, Ordering::SeqCst) + 1;
                let out = if n <= 2 { "busy" } else { "accepted" };
                let rec = make_receipt_from_post(&body, out);
                write_json_response(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
            }
        }
    });

    for _ in 0..3 {
        engine.clear_delivery_backoff(&did);
        engine.clear_target_unavailable_backoff(&tk);
        engine.clear_target_when_idle_backoff(&tk);
        dispatch_pending_once(&engine).await;
    }
    {
        let store = engine.lock_store();
        let d = store.get_delivery(&did).unwrap().unwrap();
        assert_eq!(d["status"], "accepted");
        assert_eq!(d["attempt_count"], 4);
        let page = store.message_event_page(&mid, None, WaitFor::Any, 100).unwrap();
        // Expect exact 5 events:
        // 1) message_created
        // 2) attempt 1 dispatching
        // 3) attempt 1 prepared (error.code = codex_proxy_unavailable)
        // 4) attempt 2 prepared (error.code changed -> busy!)
        // (attempt 3 identical busy suppressed!)
        // 5) attempt 4 accepted
        assert_eq!(
            page.events.len(),
            5,
            "error code transition must be recorded while identical busy is suppressed; got: {:?}",
            page.events
        );
        assert_eq!(page.events[2].data["error"]["code"], "codex_proxy_unavailable");
        assert_eq!(page.events[3].data["error"]["code"], "busy");
        assert_eq!(page.events[4].data["status"], "accepted");
    }

    // Part B: Dynamic binding rotation in `conversation_bindings` MUST reject confirmed_codex_busy_retry!
    let dyn_msg = json!({ "message_id": "msg-dyn-1" });
    let dyn_tk = r#"["synthetic-dev","codex","desktop","synthetic-dyn-thread"]"#;
    let dyn_del = json!({
        "delivery_id": "del-dyn-1",
        "message_id": "msg-dyn-1",
        "target_key": dyn_tk,
        "status": "prepared",
        "target_snapshot": {
            "machine_id": "synthetic-dev",
            "host": "codex",
            "surface": "desktop",
            "conversation_id": "synthetic-dyn-thread",
            "binding_id": "dyn-binding-1",
            "binding_generation": 1,
            "adapter_id": "codex-local-control"
        },
        "evidence": {
            "outcome": "busy",
            "delivery_id": "del-dyn-1",
            "target_key": dyn_tk,
            "evidence": {
                "operation": "deliver",
                "kind": "receipt",
                "request_sent": false
            }
        }
    });
    let matching_dyn = json!({
        "binding_id": "dyn-binding-1",
        "binding_generation": 1,
        "adapter_id": "codex-local-control",
        "identity_key": dyn_tk
    });
    let rotated_dyn = json!({
        "binding_id": "dyn-binding-1",
        "binding_generation": 2,
        "adapter_id": "codex-local-control",
        "identity_key": dyn_tk
    });
    assert!(confirmed_codex_busy_retry_with_binding(
        &engine,
        &dyn_msg,
        &dyn_del,
        Some(&matching_dyn)
    ));
    assert!(
        !confirmed_codex_busy_retry_with_binding(
            &engine,
            &dyn_msg,
            &dyn_del,
            Some(&rotated_dyn)
        ),
        "rotated dynamic binding_generation MUST block retry_failed_before_send"
    );

    srv.abort();
    let _ = fs::remove_dir_all(&root);
}
