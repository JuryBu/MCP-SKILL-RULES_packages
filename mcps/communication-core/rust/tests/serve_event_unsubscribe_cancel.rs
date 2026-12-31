//! Comprehensive positive & negative regression suite for opt-in task-resume self-reminder
//! pending cancellation (`source.cancel_pending_on_unsubscribe: true`).
//!
//! Covers all 10 isolation and concurrency invariants:
//! 1. `prepared/busy` self-reminder cancels atomically on `unsubscribe`, preserves history,
//!    and never resends across subsequent passes or cold restart.
//! 2. `unknown` self-reminder is NOT cancelled prematurely on `unsubscribe`; background Codex `GET`
//!    reconciliation cancels to `failed_before_send` ONLY when proven unsent (`busy`, `request_sent=false`),
//!    promotes to `accepted` when proven sent, and stays Fail-Closed `unknown` on 404.
//! 3. Claimed-but-unstaged event race (`claim -> unsubscribe -> stage_message`) fails atomically
//!    with `subscription_unsubscribed` and zero message/delivery rows or business calls.
//! 4. Stale cached `prepared` snapshot blocked by `claim_prepared_delivery_for_dispatch` returning
//!    `CancelledBeforeSend` with strictly zero business POSTs (including after cold restart).
//! 5. In-flight `dispatching` during `unsubscribe` is untouched while in flight; proven unsent `busy`
//!    response settles directly to `failed_before_send`, whereas `accepted` preserves `accepted`.
//! 6. Same-`alias` and same-`dedupe_key` recreation after `unsubscribe` assigns a fresh `subscription_id`:
//!    old instance deliveries stay cancelled while the new instance delivers normally.
//! 7. `pause` / `resume` NEVER cancels pending or `unknown` deliveries; `update`/`pause`/`resume`
//!    with non-self `targets` rejects `invalid_input`.
//! 8. Same `dedupe_key` resubscription with mismatched `cancel_pending_on_unsubscribe` rejects
//!    `dedupe_conflict` without mutating the existing subscription; matching flag stays idempotent.
//! 9. Ordinary unflagged `when_idle` subscriptions and plain `send_message` (even with forged args
//!    or body containing subscription IDs) are completely unaffected.
//! 10. Strict subscribe validation rejects non-self targets, multi-targets, board targets, non-timer
//!     providers, and non-boolean `cancel_pending_on_unsubscribe` values.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{SecondsFormat, Utc};
use comm_core::serve::config::{DeploymentConfig, ServiceConfig};
use comm_core::serve::engine::codex_delivery::reconcile_unknown_codex_deliveries_once;
use comm_core::serve::engine::events::{handle_events_tool, tick_events_once};
use comm_core::serve::engine::messaging::{dispatch_pending_once, handle_send_message};
use comm_core::serve::engine::CoreEngine;
use comm_core::serve::store::{
    identity_key, ClaimDeliveryOutcome, CoreStore, EventInput, EventRecordBatch,
    EventSubscriptionGuard, EventTime, StoreIdentity,
};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use uuid::Uuid;

fn temp_dir(prefix: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("comm-core-unsub-{prefix}-{}", Uuid::new_v4()));
    fs::create_dir_all(&p).unwrap();
    p
}

async fn read_http_request(
    sock: &mut tokio::net::TcpStream,
) -> Result<(String, String, Vec<u8>), String> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = sock
            .read(&mut tmp)
            .await
            .map_err(|e| format!("read headers: {e}"))?;
        if n == 0 {
            return Err("eof before headers".to_string());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let req_line = header_str.lines().next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let content_len = header_str
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once(':')?;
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
            .map_err(|e| format!("read body: {e}"))?;
        if n == 0 {
            return Err("eof before body".to_string());
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    Ok((method, path, buf[header_end..header_end + content_len].to_vec()))
}

async fn write_json(sock: &mut tokio::net::TcpStream, status: u16, body: &Value) {
    let reason = match status {
        200 => "OK",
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

fn make_receipt(body: &Value, outcome: &str) -> Value {
    let mut rec = body.clone();
    if let Some(obj) = rec.as_object_mut() {
        obj.remove("retry_failed_before_send");
        let cid = body
            .pointer("/target/conversation_id")
            .and_then(Value::as_str)
            .unwrap_or("synthetic-codex-self-001");
        obj.insert("thread_id".to_string(), json!(cid));
        obj.insert("outcome".to_string(), json!(outcome));
        obj.insert("request_sent".to_string(), json!(outcome == "accepted"));
        obj.insert(
            "turn_id".to_string(),
            if outcome == "accepted" {
                json!(format!("turn_{}", body["delivery_id"].as_str().unwrap_or("x")))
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

#[derive(Clone, Debug)]
enum PostBehavior {
    Busy,
    Accepted,
    DropAfterLedger(&'static str), // "busy" | "accepted" | "none"
}

struct MockCodexServer {
    port: u16,
    post_count: Arc<AtomicUsize>,
    turn_start_count: Arc<AtomicUsize>,
    get_count: Arc<AtomicUsize>,
    _ledger: Arc<Mutex<HashMap<String, Value>>>,
    next_post_behavior: Arc<Mutex<PostBehavior>>,
    hold_next_post: Arc<Mutex<Option<(Arc<Notify>, Arc<Notify>)>>>,
    handle: tokio::task::JoinHandle<()>,
}

impl MockCodexServer {
    async fn spawn(initial: PostBehavior) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let post_count = Arc::new(AtomicUsize::new(0));
        let turn_start_count = Arc::new(AtomicUsize::new(0));
        let get_count = Arc::new(AtomicUsize::new(0));
        let ledger: Arc<Mutex<HashMap<String, Value>>> = Arc::new(Mutex::new(HashMap::new()));
        let next_post_behavior = Arc::new(Mutex::new(initial));
        let hold_next_post: Arc<Mutex<Option<(Arc<Notify>, Arc<Notify>)>>> =
            Arc::new(Mutex::new(None));

        let pc = Arc::clone(&post_count);
        let tc = Arc::clone(&turn_start_count);
        let gc = Arc::clone(&get_count);
        let lg = Arc::clone(&ledger);
        let bh = Arc::clone(&next_post_behavior);
        let hp = Arc::clone(&hold_next_post);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let pc = Arc::clone(&pc);
                let tc = Arc::clone(&tc);
                let gc = Arc::clone(&gc);
                let lg = Arc::clone(&lg);
                let bh = Arc::clone(&bh);
                let hp = Arc::clone(&hp);
                tokio::spawn(async move {
                    let Ok((method, path, body_bytes)) = read_http_request(&mut sock).await else {
                        return;
                    };
                    if method == "GET" && path.starts_with("/v1/communication/deliveries/") {
                        gc.fetch_add(1, Ordering::SeqCst);
                        let did = path
                            .trim_start_matches("/v1/communication/deliveries/")
                            .split('?')
                            .next()
                            .unwrap_or("");
                        let rec = lg.lock().unwrap().get(did).cloned();
                        match rec {
                            Some(r) => write_json(&mut sock, 200, &json!({ "ok": true, "delivery": r })).await,
                            None => write_json(&mut sock, 404, &json!({ "ok": false, "error": { "code": "not_found" } })).await,
                        }
                        return;
                    }
                    if method == "POST" && path == "/v1/communication/deliveries" {
                        pc.fetch_add(1, Ordering::SeqCst);
                        let req: Value = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
                        let did = req["delivery_id"].as_str().unwrap_or("").to_string();
                        let retry_flag = req
                            .get("retry_failed_before_send")
                            .and_then(Value::as_bool)
                            == Some(true);

                        let gate = hp.lock().unwrap().take();
                        if let Some((arrived, release)) = gate {
                            arrived.notify_one();
                            release.notified().await;
                        }

                        // Strict :18631 idempotency check for cached busy records
                        let existing_opt = lg.lock().unwrap().get(&did).cloned();
                        if let Some(existing) = existing_opt {
                            if !retry_flag {
                                write_json(&mut sock, 200, &json!({ "ok": true, "delivery": existing }))
                                    .await;
                                return;
                            }
                        }

                        let mode = bh.lock().unwrap().clone();
                        match mode {
                            PostBehavior::Busy => {
                                let rec = make_receipt(&req, "busy");
                                lg.lock().unwrap().insert(did, rec.clone());
                                write_json(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
                            }
                            PostBehavior::Accepted => {
                                tc.fetch_add(1, Ordering::SeqCst);
                                let rec = make_receipt(&req, "accepted");
                                lg.lock().unwrap().insert(did, rec.clone());
                                write_json(&mut sock, 200, &json!({ "ok": true, "delivery": rec })).await;
                            }
                            PostBehavior::DropAfterLedger(kind) => {
                                if kind == "busy" {
                                    let rec = make_receipt(&req, "busy");
                                    lg.lock().unwrap().insert(did, rec);
                                } else if kind == "accepted" {
                                    tc.fetch_add(1, Ordering::SeqCst);
                                    let rec = make_receipt(&req, "accepted");
                                    lg.lock().unwrap().insert(did, rec);
                                }
                                drop(sock);
                            }
                        }
                    }
                });
            }
        });

        Self {
            port,
            post_count,
            turn_start_count,
            get_count,
            _ledger: ledger,
            next_post_behavior,
            hold_next_post,
            handle,
        }
    }

    fn set_behavior(&self, b: PostBehavior) {
        *self.next_post_behavior.lock().unwrap() = b;
    }

    fn posts(&self) -> usize {
        self.post_count.load(Ordering::SeqCst)
    }

    fn turn_starts(&self) -> usize {
        self.turn_start_count.load(Ordering::SeqCst)
    }

    fn gets(&self) -> usize {
        self.get_count.load(Ordering::SeqCst)
    }

    fn abort(self) {
        self.handle.abort();
    }
}

fn codex_self_caller() -> StoreIdentity {
    StoreIdentity {
        machine_id: "synthetic-dev".to_string(),
        host: "codex".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "synthetic-codex-self-001".to_string(),
    }
}

fn build_engine(root: &PathBuf, codex_port: u16) -> Arc<CoreEngine> {
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let conn_file = root.join("codex-control.json");
    fs::write(
        &conn_file,
        serde_json::to_string(&json!({
            "base_url": format!("http://127.0.0.1:{codex_port}"),
            "token": "synthetic-unsub-token-0123456789",
            "content_read_token": "synthetic-unsub-read-0123456789",
            "relay": { "host": "codex", "conversation_id": "synthetic-relay-unsub" }
        }))
        .unwrap(),
    )
    .unwrap();

    let cfg_val = json!({
        "local_machine_id": "synthetic-dev",
        "multi_recipient_enabled": true,
        "delivery_timeout_ms": 5000,
        "adapters": [
            {
                "id": "codex-local-control",
                "kind": "codex_proxy",
                "connection_file": conn_file.to_string_lossy().to_string(),
            }
        ],
        "principals": [
            {
                "id": "authorized-codex-host",
                "token": "synthetic-codex-principal-0123456789",
                "identity": {
                    "machine_id": "synthetic-dev",
                    "host": "codex",
                    "surface": "desktop",
                    "conversation_id": "*"
                },
                "caller_scope": {
                    "machine_id": "synthetic-dev",
                    "host": "codex",
                    "surface": "desktop"
                },
                "allowed_targets": ["codex-self-binding", "codex-peer-binding"],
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
                "conversation_id": "synthetic-codex-self-001",
                "binding_id": "codex-self-binding",
                "binding_generation": 1,
                "adapter_id": "codex-local-control",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            },
            {
                "machine_id": "synthetic-dev",
                "host": "codex",
                "surface": "desktop",
                "conversation_id": "synthetic-codex-peer-002",
                "binding_id": "codex-peer-binding",
                "binding_generation": 1,
                "adapter_id": "codex-local-control",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            }
        ],
        "conversation_routes": []
    });
    let dep_val = json!({
        "events": {
            "enabled": true,
            "principalIds": ["authorized-codex-host"]
        },
        "boards": {
            "enabled": true,
            "principalIds": ["authorized-codex-host"]
        }
    });
    let cfg: ServiceConfig = serde_json::from_value(cfg_val).unwrap();
    let dep: DeploymentConfig = serde_json::from_value(dep_val).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    CoreEngine::build(store, cfg, state_dir, Some(dep)).unwrap()
}

fn fire_timer_sub_immediately(engine: &CoreEngine, sub_id: &str, title: &str) {
    let now_ms = Utc::now().timestamp_millis();
    let mut store = engine.lock_store();
    let sub = store
        .get_event_subscription_by_id(sub_id)
        .unwrap()
        .expect("subscription exists");
    let res = store
        .record_matched_events_and_advance_cursor(
            EventRecordBatch {
                subscription_id: sub.subscription_id.clone(),
                expected_revision: sub.revision,
                events: vec![EventInput {
                    external_event_id: format!("timer-fire-{}", Uuid::new_v4()),
                    topic: "timer.fired".to_string(),
                    title: title.to_string(),
                    summary: "task resume ping".to_string(),
                    payload: json!({}),
                    trace_id: None,
                    hop_count: 0,
                    occurred_at: Some(EventTime::UnixMillis(now_ms)),
                }],
                next_poll_at: Some(now_ms + 300_000),
                ..Default::default()
            },
            now_ms,
        )
        .unwrap();
    assert_eq!(res.recorded, 1);
    assert_eq!(res.deliveries, 1);
}

#[tokio::test]
async fn prepared_busy_self_reminder_cancels_on_unsubscribe_and_never_resends_even_after_restart() {
    let root = temp_dir("busy-cancel");
    let mock = MockCodexServer::spawn(PostBehavior::Busy).await;
    let engine = build_engine(&root, mock.port);
    let principal = engine.config.principals[0].clone();
    let caller = codex_self_caller();
    let target_key = identity_key(&caller).unwrap();

    // 1. Subscribe with explicit `cancel_pending_on_unsubscribe: true` & `when_idle`
    let sub_res = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "task-keepalive-1",
            "provider": "timer",
            "source": {
                "kind": "cron",
                "expr": "*/12 * * * *",
                "title": "任务防断提醒",
                "cancel_pending_on_unsubscribe": true
            },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap();
    let sub_id = sub_res["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();

    // 2. Fire once -> enters core queue, first POST returns busy (reproduces prepared/busy path)
    fire_timer_sub_immediately(&engine, &sub_id, "防断触发");
    tick_events_once(&engine).await;
    dispatch_pending_once(&engine).await;

    let (mid, did) = {
        let store = engine.lock_store();
        let dels = store
            .list_deliveries_for_targets(&[target_key.as_str()], Some(&["prepared"]), 16, None)
            .unwrap();
        assert_eq!(dels.len(), 1, "expected 1 prepared/busy delivery before unsubscribe");
        assert_eq!(dels[0]["error"]["code"], "busy");
        assert_eq!(dels[0]["evidence"]["evidence"]["kind"], "receipt");
        assert_eq!(dels[0]["evidence"]["evidence"]["request_sent"], false);
        (
            dels[0]["message_id"].as_str().unwrap().to_string(),
            dels[0]["delivery_id"].as_str().unwrap().to_string(),
        )
    };
    let posts_before_unsub = mock.posts();
    assert_eq!(posts_before_unsub, 1);
    assert_eq!(mock.turn_starts(), 0);

    // 3. Unsubscribe -> MUST atomically cancel the prepared delivery in-place & keep full history
    let unsub_res = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "unsubscribe", "subscription_id": sub_id }),
    )
    .unwrap();
    assert_eq!(unsub_res["removed"], true);
    assert_eq!(unsub_res["cancelled_pending_deliveries"], 1);

    {
        let store = engine.lock_store();
        let d = store.get_delivery(&did).unwrap().unwrap();
        let m = store.get_message(&mid).unwrap().unwrap();
        let events = store
            .message_event_page(&mid, None, comm_core::serve::store::WaitFor::Any, 50)
            .unwrap();
        assert_eq!(d["status"], "failed_before_send");
        assert_eq!(m["delivery_status"], "failed_before_send");
        assert_eq!(d["error"]["code"], "subscription_unsubscribed");
        assert_eq!(d["evidence"]["reason"], "subscription_unsubscribed");
        assert_eq!(d["evidence"]["evidence"]["request_sent"], false);
        assert!(
            events.events.len() >= 2,
            "history events must be preserved after cancellation"
        );
    }

    // 4. Flip Codex idle (Accepted), clear all in-memory backoffs, dispatch + simulate cold restart
    mock.set_behavior(PostBehavior::Accepted);
    engine.clear_delivery_backoff(&did);
    engine.clear_target_when_idle_backoff(&target_key);
    dispatch_pending_once(&engine).await;
    drop(engine);

    let engine_restarted = build_engine(&root, mock.port);
    dispatch_pending_once(&engine_restarted).await;
    assert_eq!(
        mock.posts(),
        posts_before_unsub,
        "zero new business POSTs allowed after unsubscribe or restart"
    );
    assert_eq!(mock.turn_starts(), 0, "zero turn/start allowed after unsubscribe");

    mock.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn unknown_self_reminder_reconciles_after_unsubscribe_cancelling_only_when_proven_unsent() {
    let root = temp_dir("unknown-reconcile");
    let mock = MockCodexServer::spawn(PostBehavior::DropAfterLedger("busy")).await;
    let engine = build_engine(&root, mock.port);
    let principal = engine.config.principals[0].clone();
    let caller = codex_self_caller();
    let target_key = identity_key(&caller).unwrap();

    // Helper: create sub -> trigger -> dispatch into unknown -> unsubscribe -> assert stays unknown
    let make_unknown_and_unsub = |alias: &'static str, drop_kind: &'static str| {
        let eng = Arc::clone(&engine);
        let p = principal.clone();
        let c = caller.clone();
        let tk = target_key.clone();
        let bh = Arc::clone(&mock.next_post_behavior);
        async move {
            *bh.lock().unwrap() = PostBehavior::DropAfterLedger(drop_kind);
            let sub_res = handle_events_tool(
                &eng,
                &p,
                &c,
                &json!({
                    "action": "subscribe",
                    "alias": alias,
                    "provider": "timer",
                    "source": {
                        "kind": "interval",
                        "interval_sec": 60,
                        "cancel_pending_on_unsubscribe": true
                    },
                    "delivery_policy": "when_idle",
                    "coalesce_ms": 0
                }),
            )
            .unwrap();
            let sub_id = sub_res["subscription"]["subscription_id"]
                .as_str()
                .unwrap()
                .to_string();
            fire_timer_sub_immediately(&eng, &sub_id, alias);
            tick_events_once(&eng).await;
            dispatch_pending_once(&eng).await;

            let (mid, did) = {
                let store = eng.lock_store();
                let unk = store
                    .list_deliveries_for_targets(&[tk.as_str()], Some(&["unknown"]), 32, None)
                    .unwrap();
                let found = unk
                    .into_iter()
                    .find(|d| {
                        let m = store
                            .get_message(d["message_id"].as_str().unwrap())
                            .unwrap()
                            .unwrap();
                        m.pointer("/event_subscription_guard/subscription_id")
                            .and_then(Value::as_str)
                            == Some(sub_id.as_str())
                    })
                    .expect("delivery should have become unknown after post drop");
                (
                    found["message_id"].as_str().unwrap().to_string(),
                    found["delivery_id"].as_str().unwrap().to_string(),
                )
            };

            let unsub = handle_events_tool(
                &eng,
                &p,
                &c,
                &json!({ "action": "unsubscribe", "subscription_id": sub_id }),
            )
            .unwrap();
            // Unsubscribe MUST NOT touch `unknown` deliveries!
            assert_eq!(unsub["cancelled_pending_deliveries"], 0);
            let status_right_after_unsub = eng
                .lock_store()
                .get_delivery(&did)
                .unwrap()
                .unwrap()["status"]
                .as_str()
                .unwrap()
                .to_string();
            assert_eq!(
                status_right_after_unsub, "unknown",
                "unsubscribe must never blindly cancel an unknown delivery before reconciliation"
            );
            (mid, did)
        }
    };

    // 2a: unknown -> GET returns busy(request_sent=false) -> cancels directly to failed_before_send (reproduces unknown -> GET busy path)
    let (mid_busy, did_busy) = make_unknown_and_unsub("unsub-unk-busy", "busy").await;
    // 2b: unknown -> GET returns accepted(request_sent=true) -> honestly promotes to accepted
    let (mid_acc, did_acc) = make_unknown_and_unsub("unsub-unk-accepted", "accepted").await;
    // 2c: unknown -> GET returns 404 -> strictly stays Fail-Closed unknown
    let (mid_404, did_404) = make_unknown_and_unsub("unsub-unk-404", "none").await;

    let posts_after_drops = mock.posts();
    let turns_after_drops = mock.turn_starts();
    assert_eq!(posts_after_drops, 3);
    assert_eq!(turns_after_drops, 1);

    mock.set_behavior(PostBehavior::Accepted);
    let reconciled = reconcile_unknown_codex_deliveries_once(&engine).await;
    assert_eq!(reconciled, 2, "busy-cancel and accepted should both reconcile");
    assert!(mock.gets() >= 3, "all three unknown deliveries should be queried via GET");

    // Dispatch again to prove 0 resend / 0 turn/start for cancelled or 404 deliveries
    dispatch_pending_once(&engine).await;
    assert_eq!(
        mock.posts(),
        posts_after_drops,
        "reconciling unsubscribed unknown(busy) must NEVER resend POST"
    );
    assert_eq!(
        mock.turn_starts(),
        turns_after_drops,
        "zero new turn/start after reconciliation"
    );

    {
        let store = engine.lock_store();
        // 2a verified
        let d_busy = store.get_delivery(&did_busy).unwrap().unwrap();
        let m_busy = store.get_message(&mid_busy).unwrap().unwrap();
        assert_eq!(d_busy["status"], "failed_before_send");
        assert_eq!(m_busy["delivery_status"], "failed_before_send");
        assert_eq!(d_busy["error"]["code"], "subscription_unsubscribed");
        assert_eq!(d_busy["evidence"]["evidence"]["operation"], "query");
        assert_eq!(d_busy["evidence"]["evidence"]["kind"], "receipt");
        assert_eq!(d_busy["evidence"]["evidence"]["request_sent"], false);

        // 2b verified
        let d_acc = store.get_delivery(&did_acc).unwrap().unwrap();
        let m_acc = store.get_message(&mid_acc).unwrap().unwrap();
        assert_eq!(d_acc["status"], "accepted");
        assert_eq!(m_acc["delivery_status"], "accepted");

        // 2c verified
        let d_404 = store.get_delivery(&did_404).unwrap().unwrap();
        let m_404 = store.get_message(&mid_404).unwrap().unwrap();
        assert_eq!(d_404["status"], "unknown");
        assert_eq!(m_404["delivery_status"], "unknown");
    }

    mock.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn claimed_event_before_stage_is_atomically_rejected_after_unsubscribe() {
    let root = temp_dir("claim-before-stage");
    let mock = MockCodexServer::spawn(PostBehavior::Accepted).await;
    let engine = build_engine(&root, mock.port);
    let principal = engine.config.principals[0].clone();
    let caller = codex_self_caller();
    let owner_key = identity_key(&caller).unwrap();

    let sub_res = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "race-claim-stage",
            "provider": "timer",
            "source": {
                "kind": "interval",
                "interval_sec": 60,
                "cancel_pending_on_unsubscribe": true
            },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap();
    let sub_id = sub_res["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. Fire & claim ready event delivery into memory (simulating `tick_events_once` mid-flight)
    fire_timer_sub_immediately(&engine, &sub_id, "竞态触发");
    let claims = engine
        .lock_store()
        .claim_ready_event_deliveries(Utc::now().timestamp_millis() + 1000, 16)
        .unwrap();
    assert_eq!(claims.len(), 1);

    // 2. Concurrent unsubscribe happens BEFORE `stage_message` runs!
    handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "unsubscribe", "subscription_id": sub_id }),
    )
    .unwrap();

    // 3. Attempting to stage the claimed event into core queue MUST atomically fail with `subscription_unsubscribed`
    let now_str = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let mid = Uuid::new_v4().to_string();
    let did = Uuid::new_v4().to_string();
    let msg_rec = json!({
        "message_id": mid,
        "source_key": format!("[\"synthetic-dev\",\"event\",\"system\",\"{sub_id}\"]"),
        "target_key": owner_key,
        "dedupe_key": claims[0].lease.batch_key,
        "payload_hash": "a".repeat(64),
        "principal_id": "system:event-notifier",
        "source_identity_version": 2,
        "event_subscription_guard": EventSubscriptionGuard {
            subscription_id: sub_id.clone(),
            owner_key: owner_key.clone(),
            cancel_pending_on_unsubscribe: true,
        },
        "envelope": {
            "caller": { "machine_id": "synthetic-dev", "host": "event", "surface": "system", "conversation_id": sub_id },
            "origin": { "kind": "external_event", "channel": "event_hub", "source_ref": "race" },
            "target": caller,
            "text": "should never stage",
            "delivery_policy": "when_idle",
            "expires_at": null
        },
        "created_at": now_str,
        "delivery_status": "prepared"
    });
    let del_rec = json!({
        "delivery_id": did,
        "message_id": mid,
        "target_key": owner_key,
        "target_snapshot": {
            "machine_id": "synthetic-dev",
            "host": "codex",
            "surface": "desktop",
            "conversation_id": "synthetic-codex-self-001",
            "binding_id": "codex-self-binding",
            "binding_generation": 1,
            "adapter_id": "codex-local-control"
        },
        "status": "prepared",
        "attempt_count": 0,
        "created_at": now_str,
        "updated_at": now_str
    });
    let err = engine
        .lock_store()
        .stage_message(&msg_rec, &del_rec)
        .unwrap_err();
    assert!(
        err.to_string().contains("subscription_unsubscribed"),
        "expected subscription_unsubscribed conflict, got {err}"
    );
    assert!(engine.lock_store().get_message(&mid).unwrap().is_none());
    assert!(engine.lock_store().get_delivery(&did).unwrap().is_none());
    assert_eq!(mock.posts(), 0);
    assert_eq!(mock.turn_starts(), 0);

    mock.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn stale_prepared_snapshot_blocked_by_claim_transaction_with_zero_business_calls() {
    let root = temp_dir("stale-snapshot");
    let mock = MockCodexServer::spawn(PostBehavior::Accepted).await;
    let engine = build_engine(&root, mock.port);
    let principal = engine.config.principals[0].clone();
    let caller = codex_self_caller();
    let target_key = identity_key(&caller).unwrap();

    let sub_res = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "stale-snap-sub",
            "provider": "timer",
            "source": {
                "kind": "interval",
                "interval_sec": 60,
                "cancel_pending_on_unsubscribe": true
            },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap();
    let sub_id = sub_res["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Stage a guarded prepared message while sub exists (without running dispatcher yet)
    let now_str = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let mid = Uuid::new_v4().to_string();
    let did = Uuid::new_v4().to_string();
    let msg_rec = json!({
        "message_id": mid,
        "source_key": format!("[\"synthetic-dev\",\"event\",\"system\",\"{sub_id}\"]"),
        "target_key": target_key,
        "dedupe_key": format!("stale-snap-{}", Uuid::new_v4()),
        "payload_hash": "b".repeat(64),
        "principal_id": "system:event-notifier",
        "source_identity_version": 2,
        "event_subscription_guard": EventSubscriptionGuard {
            subscription_id: sub_id.clone(),
            owner_key: target_key.clone(),
            cancel_pending_on_unsubscribe: true,
        },
        "envelope": {
            "caller": { "machine_id": "synthetic-dev", "host": "event", "surface": "system", "conversation_id": sub_id },
            "origin": { "kind": "external_event", "channel": "event_hub", "source_ref": "stale" },
            "target": caller,
            "text": "stale snapshot must not send",
            "delivery_policy": "when_idle",
            "expires_at": null
        },
        "created_at": now_str,
        "delivery_status": "prepared"
    });
    let del_rec = json!({
        "delivery_id": did,
        "message_id": mid,
        "target_key": target_key,
        "target_snapshot": {
            "machine_id": "synthetic-dev",
            "host": "codex",
            "surface": "desktop",
            "conversation_id": "synthetic-codex-self-001",
            "binding_id": "codex-self-binding",
            "binding_generation": 1,
            "adapter_id": "codex-local-control"
        },
        "status": "prepared",
        "attempt_count": 0,
        "created_at": now_str,
        "updated_at": now_str
    });
    engine.lock_store().stage_message(&msg_rec, &del_rec).unwrap();

    // Simulate a stale queue snapshot already read by a dispatcher worker BEFORE unsubscribe,
    // by testing `claim_prepared_delivery_for_dispatch` directly after removing the subscription row,
    // AND testing full `dispatch_pending_once` on a second staged row after raw row removal + restart.
    let mid2 = Uuid::new_v4().to_string();
    let did2 = Uuid::new_v4().to_string();
    let mut msg_rec2 = msg_rec.clone();
    msg_rec2["message_id"] = json!(mid2);
    msg_rec2["dedupe_key"] = json!(format!("stale-snap2-{}", Uuid::new_v4()));
    let mut del_rec2 = del_rec.clone();
    del_rec2["delivery_id"] = json!(did2);
    del_rec2["message_id"] = json!(mid2);
    engine
        .lock_store()
        .stage_message(&msg_rec2, &del_rec2)
        .unwrap();

    // Remove subscription directly (simulating out-of-band / pre-cancelled race where `prepared` row still existed)
    {
        let conn_db = rusqlite::Connection::open(root.join("state").join("core.sqlite")).unwrap();
        conn_db
            .execute(
                "DELETE FROM event_subscriptions WHERE subscription_id = ?",
                [sub_id.as_str()],
            )
            .unwrap();
    }

    // 1. Direct claim transaction MUST return strongly-typed `CancelledBeforeSend` (NEVER `Claimed`)
    let outcome = engine
        .lock_store()
        .claim_prepared_delivery_for_dispatch(
            &did,
            0,
            &json!({ "status": "dispatching", "attempt_count": 1, "updated_at": now_str }),
            true,
        )
        .unwrap();
    assert!(
        matches!(outcome, ClaimDeliveryOutcome::CancelledBeforeSend(ref d) if d["status"] == "failed_before_send"),
        "expected CancelledBeforeSend, got {outcome:?}"
    );

    // 2. Full `dispatch_pending_once` on remaining `did2` MUST cancel with ZERO business POSTs
    dispatch_pending_once(&engine).await;
    assert_eq!(mock.posts(), 0, "stale prepared snapshot MUST produce 0 POSTs");
    assert_eq!(mock.turn_starts(), 0);
    {
        let store = engine.lock_store();
        assert_eq!(
            store.get_delivery(&did2).unwrap().unwrap()["status"],
            "failed_before_send"
        );
        assert_eq!(
            store.get_delivery(&did2).unwrap().unwrap()["error"]["code"],
            "subscription_unsubscribed"
        );
    }

    // 3. Cold restart must also stay silent
    drop(engine);
    let restarted = build_engine(&root, mock.port);
    dispatch_pending_once(&restarted).await;
    assert_eq!(mock.posts(), 0);
    assert_eq!(mock.turn_starts(), 0);

    mock.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn inflight_dispatching_unsubscribe_cancels_unsent_busy_but_preserves_accepted() {
    let root = temp_dir("inflight-unsub");
    let mock = MockCodexServer::spawn(PostBehavior::Busy).await;
    let engine = build_engine(&root, mock.port);
    let principal = engine.config.principals[0].clone();
    let caller = codex_self_caller();
    let target_key = identity_key(&caller).unwrap();

    // --- 5a: In-flight `dispatching` receives unsubscribe, then proxy returns `busy(request_sent=false)` ---
    let sub_a = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "inflight-busy",
            "provider": "timer",
            "source": { "kind": "interval", "interval_sec": 60, "cancel_pending_on_unsubscribe": true },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap()["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();

    let arrived_a = Arc::new(Notify::new());
    let release_a = Arc::new(Notify::new());
    *mock.hold_next_post.lock().unwrap() = Some((Arc::clone(&arrived_a), Arc::clone(&release_a)));

    fire_timer_sub_immediately(&engine, &sub_a, "在途繁忙测试");
    let eng_tick = Arc::clone(&engine);
    let tick_task = tokio::spawn(async move {
        tick_events_once(&eng_tick).await;
    });
    let eng_disp = Arc::clone(&engine);
    // Drive dispatcher until the POST hits the mock gate
    let disp_task = tokio::spawn(async move {
        for _ in 0..40 {
            dispatch_pending_once(&eng_disp).await;
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    });

    tokio::time::timeout(Duration::from_secs(5), arrived_a.notified())
        .await
        .expect("in-flight POST should reach mock server");

    // Verify delivery is currently `dispatching`
    let did_a = {
        let store = engine.lock_store();
        let disps = store
            .list_deliveries_for_targets(&[target_key.as_str()], Some(&["dispatching"]), 16, None)
            .unwrap();
        assert_eq!(disps.len(), 1);
        disps[0]["delivery_id"].as_str().unwrap().to_string()
    };

    // Unsubscribe while in-flight -> MUST NOT touch the `dispatching` row!
    let unsub_a = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "unsubscribe", "subscription_id": sub_a }),
    )
    .unwrap();
    assert_eq!(unsub_a["cancelled_pending_deliveries"], 0);
    assert_eq!(
        engine.lock_store().get_delivery(&did_a).unwrap().unwrap()["status"],
        "dispatching"
    );

    // Release mock to return `busy(request_sent=false)` -> commit MUST settle directly to `failed_before_send`
    release_a.notify_one();
    let _ = tick_task.await;
    disp_task.abort();
    let _ = disp_task.await;

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let st = engine.lock_store().get_delivery(&did_a).unwrap().unwrap();
        if st["status"] != "dispatching" {
            assert_eq!(st["status"], "failed_before_send", "in-flight busy after unsub must cancel: {st}");
            assert_eq!(st["error"]["code"], "subscription_unsubscribed");
            assert_eq!(st["evidence"]["evidence"]["request_sent"], false);
            break;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let posts_after_5a = mock.posts();
    mock.set_behavior(PostBehavior::Accepted);
    engine.clear_target_when_idle_backoff(&target_key);
    dispatch_pending_once(&engine).await;
    assert_eq!(mock.posts(), posts_after_5a, "cancelled in-flight busy must never resend");

    // --- 5b: In-flight `dispatching` receives unsubscribe, then proxy returns `accepted(request_sent=true)` ---
    let sub_b = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "inflight-accepted",
            "provider": "timer",
            "source": { "kind": "interval", "interval_sec": 60, "cancel_pending_on_unsubscribe": true },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap()["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();

    let arrived_b = Arc::new(Notify::new());
    let release_b = Arc::new(Notify::new());
    *mock.hold_next_post.lock().unwrap() = Some((Arc::clone(&arrived_b), Arc::clone(&release_b)));

    fire_timer_sub_immediately(&engine, &sub_b, "在途成功测试");
    let eng_tick2 = Arc::clone(&engine);
    let tick_task2 = tokio::spawn(async move {
        tick_events_once(&eng_tick2).await;
    });
    let eng_disp2 = Arc::clone(&engine);
    let disp_task2 = tokio::spawn(async move {
        for _ in 0..40 {
            dispatch_pending_once(&eng_disp2).await;
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    });

    tokio::time::timeout(Duration::from_secs(5), arrived_b.notified())
        .await
        .expect("in-flight POST 5b should reach mock");

    let did_b = {
        let store = engine.lock_store();
        let disps = store
            .list_deliveries_for_targets(&[target_key.as_str()], Some(&["dispatching"]), 16, None)
            .unwrap();
        assert_eq!(disps.len(), 1);
        disps[0]["delivery_id"].as_str().unwrap().to_string()
    };

    handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "unsubscribe", "subscription_id": sub_b }),
    )
    .unwrap();
    release_b.notify_one();
    let _ = tick_task2.await;
    disp_task2.abort();
    let _ = disp_task2.await;

    let deadline2 = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let st = engine.lock_store().get_delivery(&did_b).unwrap().unwrap();
        if st["status"] != "dispatching" {
            assert_eq!(st["status"], "accepted", "in-flight accepted must be preserved honestly: {st}");
            break;
        }
        assert!(tokio::time::Instant::now() < deadline2);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    mock.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn same_alias_and_dedupe_key_recreation_isolates_old_and_new_instances() {
    let root = temp_dir("recreate-isolation");
    let mock = MockCodexServer::spawn(PostBehavior::DropAfterLedger("busy")).await;
    let engine = build_engine(&root, mock.port);
    let principal = engine.config.principals[0].clone();
    let caller = codex_self_caller();
    let target_key = identity_key(&caller).unwrap();

    // 1. Create sub-1 with alias + dedupe_key, produce an unknown(busy) delivery
    let sub1 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "reused-keepalive",
            "dedupe_key": "reused-dedupe-001",
            "provider": "timer",
            "source": { "kind": "cron", "expr": "*/12 * * * *", "cancel_pending_on_unsubscribe": true },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap()["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();

    fire_timer_sub_immediately(&engine, &sub1, "旧实例触发");
    tick_events_once(&engine).await;
    dispatch_pending_once(&engine).await;
    let old_did = engine
        .lock_store()
        .list_deliveries_for_targets(&[target_key.as_str()], Some(&["unknown"]), 16, None)
        .unwrap()[0]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();

    // 2. Unsubscribe sub-1, then IMMEDIATELY recreate with the EXACT same alias & dedupe_key!
    handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "unsubscribe", "subscription_id": sub1 }),
    )
    .unwrap();

    let sub2 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "reused-keepalive",
            "dedupe_key": "reused-dedupe-001",
            "provider": "timer",
            "source": { "kind": "cron", "expr": "*/12 * * * *", "cancel_pending_on_unsubscribe": true },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap()["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(sub1, sub2, "recreated subscription must have a new subscription_id");

    // 3. Reconcile old_did: even though sub2 has identical alias & dedupe_key, old_did MUST cancel!
    mock.set_behavior(PostBehavior::Accepted);
    reconcile_unknown_codex_deliveries_once(&engine).await;
    dispatch_pending_once(&engine).await;
    assert_eq!(
        engine.lock_store().get_delivery(&old_did).unwrap().unwrap()["status"],
        "failed_before_send"
    );
    assert_eq!(mock.turn_starts(), 0, "old instance must never be resurrected by same-alias sub2");

    // 4. Fire new sub-2 -> MUST deliver normally to accepted!
    fire_timer_sub_immediately(&engine, &sub2, "新实例触发");
    tick_events_once(&engine).await;
    dispatch_pending_once(&engine).await;
    assert_eq!(mock.turn_starts(), 1, "new instance sub2 must deliver cleanly");

    mock.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn pause_and_resume_never_cancel_pending_and_target_updates_stay_self_only() {
    let root = temp_dir("pause-resume");
    let mock = MockCodexServer::spawn(PostBehavior::Busy).await;
    let engine = build_engine(&root, mock.port);
    let principal = engine.config.principals[0].clone();
    let caller = codex_self_caller();
    let target_key = identity_key(&caller).unwrap();

    let sub_id = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "pause-test",
            "provider": "timer",
            "source": { "kind": "interval", "interval_sec": 60, "cancel_pending_on_unsubscribe": true },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap()["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Update / pause / resume with non-self target MUST ALL be rejected!
    let peer_target = json!([{
        "machine_id": "synthetic-dev",
        "host": "codex",
        "surface": "desktop",
        "conversation_id": "synthetic-codex-peer-002"
    }]);
    for act in ["update", "pause", "resume"] {
        let err = handle_events_tool(
            &engine,
            &principal,
            &caller,
            &json!({
                "action": act,
                "subscription_id": sub_id,
                "targets": peer_target
            }),
        )
        .unwrap_err();
        assert_eq!(err.code, "invalid_input", "{act} must reject non-self targets");
    }

    // Fire -> busy -> prepared, then PAUSE subscription
    fire_timer_sub_immediately(&engine, &sub_id, "暂停测试");
    tick_events_once(&engine).await;
    dispatch_pending_once(&engine).await;
    let did = engine
        .lock_store()
        .list_deliveries_for_targets(&[target_key.as_str()], Some(&["prepared"]), 16, None)
        .unwrap()[0]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();

    handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "pause", "subscription_id": sub_id }),
    )
    .unwrap();

    // Pausing MUST NOT cancel the existing prepared delivery; when target becomes idle it delivers!
    mock.set_behavior(PostBehavior::Accepted);
    engine.clear_delivery_backoff(&did);
    engine.clear_target_when_idle_backoff(&target_key);
    dispatch_pending_once(&engine).await;
    assert_eq!(
        engine.lock_store().get_delivery(&did).unwrap().unwrap()["status"],
        "accepted",
        "paused subscription row still exists and must NEVER be treated as unsubscribed"
    );
    assert_eq!(mock.turn_starts(), 1);

    // Resume the subscription and confirm it returns to active, settles the first event_delivery,
    // and continues delivering subsequent triggers cleanly.
    let resumed = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "resume", "subscription_id": sub_id }),
    )
    .unwrap();
    assert_eq!(resumed["subscription"]["status"], "active");
    tokio::time::sleep(Duration::from_millis(3200)).await;
    tick_events_once(&engine).await;
    fire_timer_sub_immediately(&engine, &sub_id, "恢复后触发");
    tick_events_once(&engine).await;
    dispatch_pending_once(&engine).await;
    assert_eq!(
        mock.turn_starts(),
        2,
        "resumed subscription must continue delivering normally"
    );

    mock.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn same_dedupe_key_with_mismatched_cancel_flag_rejects_conflict_without_mutating_existing() {
    let root = temp_dir("dedupe-conflict");
    let mock = MockCodexServer::spawn(PostBehavior::Accepted).await;
    let engine = build_engine(&root, mock.port);
    let principal = engine.config.principals[0].clone();
    let caller = codex_self_caller();

    // 1. Create an unflagged timer subscription with dedupe_key="dk-shared"
    let first = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "dk-old",
            "dedupe_key": "dk-shared",
            "provider": "timer",
            "source": { "kind": "cron", "expr": "*/12 * * * *" },
            "delivery_policy": "when_idle"
        }),
    )
    .unwrap();
    let old_id = first["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(first["duplicate"], false);

    // 2. Resubscribing same dedupe_key with `cancel_pending_on_unsubscribe: true` MUST fail `dedupe_conflict`
    let err = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "dk-old-upgrade",
            "dedupe_key": "dk-shared",
            "provider": "timer",
            "source": { "kind": "cron", "expr": "*/12 * * * *", "cancel_pending_on_unsubscribe": true },
            "delivery_policy": "when_idle"
        }),
    )
    .unwrap_err();
    assert_eq!(err.code, "dedupe_conflict");

    // Verify existing subscription was NOT silently mutated
    let reread = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "get", "subscription_id": old_id }),
    )
    .unwrap();
    assert!(
        reread["subscription"]["source"]
            .get("cancel_pending_on_unsubscribe")
            .is_none(),
        "existing subscription must not be silently mutated"
    );

    // 3. Matching unflagged dedupe_key still returns idempotent duplicate=true
    let dup = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "dk-old",
            "dedupe_key": "dk-shared",
            "provider": "timer",
            "source": { "kind": "cron", "expr": "*/12 * * * *" },
            "delivery_policy": "when_idle"
        }),
    )
    .unwrap();
    assert_eq!(dup["duplicate"], true);
    assert_eq!(dup["subscription"]["subscription_id"], old_id);

    // 4. Reverse direction: flagged subscription rejects unflagged same dedupe_key
    let flagged = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "dk-flagged",
            "dedupe_key": "dk-shared-2",
            "provider": "timer",
            "source": { "kind": "cron", "expr": "*/12 * * * *", "cancel_pending_on_unsubscribe": true },
            "delivery_policy": "when_idle"
        }),
    )
    .unwrap();
    let flagged_id = flagged["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();
    let err2 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "dk-flagged-downgrade",
            "dedupe_key": "dk-shared-2",
            "provider": "timer",
            "source": { "kind": "cron", "expr": "*/12 * * * *" },
            "delivery_policy": "when_idle"
        }),
    )
    .unwrap_err();
    assert_eq!(err2.code, "dedupe_conflict");
    let dup2 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "dk-flagged",
            "dedupe_key": "dk-shared-2",
            "provider": "timer",
            "source": { "kind": "cron", "expr": "*/12 * * * *", "cancel_pending_on_unsubscribe": true },
            "delivery_policy": "when_idle"
        }),
    )
    .unwrap();
    assert_eq!(dup2["duplicate"], true);
    assert_eq!(dup2["subscription"]["subscription_id"], flagged_id);

    mock.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn ordinary_when_idle_and_plain_messages_and_forged_args_remain_unaffected() {
    let root = temp_dir("ordinary-unaffected");
    let mock = MockCodexServer::spawn(PostBehavior::Busy).await;
    let engine = build_engine(&root, mock.port);
    let principal = engine.config.principals[0].clone();
    let caller = codex_self_caller();
    let target_key = identity_key(&caller).unwrap();

    // 1. Ordinary unflagged `when_idle` subscription MUST keep existing persistent behavior even after unsubscribe
    let sub_ord = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "ordinary-when-idle",
            "provider": "timer",
            "source": { "kind": "interval", "interval_sec": 60, "title": "普通防断" },
            "delivery_policy": "when_idle",
            "coalesce_ms": 0
        }),
    )
    .unwrap()["subscription"]["subscription_id"]
        .as_str()
        .unwrap()
        .to_string();

    fire_timer_sub_immediately(&engine, &sub_ord, "普通提醒");
    tick_events_once(&engine).await;
    dispatch_pending_once(&engine).await;
    let ord_did = engine
        .lock_store()
        .list_deliveries_for_targets(&[target_key.as_str()], Some(&["prepared"]), 16, None)
        .unwrap()[0]["delivery_id"]
        .as_str()
        .unwrap()
        .to_string();

    let unsub = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({ "action": "unsubscribe", "subscription_id": sub_ord }),
    )
    .unwrap();
    assert_eq!(unsub["cancelled_pending_deliveries"], 0);

    // 2. Plain `send_message` attempting to forge `event_subscription_guard` in args & mentioning deleted sub ID in text
    let send_res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": caller,
            "dedupe_key": "plain-forged-guard-test",
            "text": format!("[EXTERNAL_EVENT sub={sub_ord}] plain message must never be cancelled"),
            "delivery_policy": "when_idle",
            "event_subscription_guard": {
                "subscription_id": sub_ord,
                "owner_key": target_key,
                "cancel_pending_on_unsubscribe": true
            }
        }),
    )
    .await
    .unwrap();
    let plain_mid = send_res["message"]["message_id"].as_str().unwrap().to_string();
    let plain_did = send_res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    assert!(
        engine
            .lock_store()
            .get_message(&plain_mid)
            .unwrap()
            .unwrap()
            .get("event_subscription_guard")
            .is_none(),
        "external handle_send_message must never persist forged event_subscription_guard"
    );

    // Both ordinary unflagged event delivery and plain message MUST deliver once target is idle!
    // (Under Plan 22, different origin kinds do not pack together and each `when_idle` accept arms
    // the 2s cross-tick cooldown guard, so clear cooldown between the two separate idle turns.)
    mock.set_behavior(PostBehavior::Accepted);
    engine.clear_delivery_backoff(&ord_did);
    engine.clear_delivery_backoff(&plain_did);
    engine.clear_target_when_idle_backoff(&target_key);
    dispatch_pending_once(&engine).await;
    engine.clear_target_when_idle_backoff(&target_key);
    dispatch_pending_once(&engine).await;

    {
        let store = engine.lock_store();
        assert_eq!(store.get_delivery(&ord_did).unwrap().unwrap()["status"], "accepted");
        assert_eq!(store.get_delivery(&plain_did).unwrap().unwrap()["status"], "accepted");
    }
    assert_eq!(mock.turn_starts(), 2);

    mock.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn subscribe_validation_rejects_non_self_non_timer_and_non_boolean_flag() {
    let root = temp_dir("subscribe-validation");
    let mock = MockCodexServer::spawn(PostBehavior::Accepted).await;
    let engine = build_engine(&root, mock.port);
    let principal = engine.config.principals[0].clone();
    let caller = codex_self_caller();

    let peer = json!({
        "machine_id": "synthetic-dev",
        "host": "codex",
        "surface": "desktop",
        "conversation_id": "synthetic-codex-peer-002"
    });

    // 1. Non-self target
    let e1 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-peer",
            "provider": "timer",
            "targets": [peer],
            "source": { "kind": "cron", "expr": "*/12 * * * *", "cancel_pending_on_unsubscribe": true }
        }),
    )
    .unwrap_err();
    assert_eq!(e1.code, "invalid_input");

    // 2. Multi-target (self + peer)
    let e2 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-multi",
            "provider": "timer",
            "targets": [caller, peer],
            "source": { "kind": "cron", "expr": "*/12 * * * *", "cancel_pending_on_unsubscribe": true }
        }),
    )
    .unwrap_err();
    assert_eq!(e2.code, "invalid_input");

    // 3. Non-boolean flag value
    let e3 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-type",
            "provider": "timer",
            "source": { "kind": "cron", "expr": "*/12 * * * *", "cancel_pending_on_unsubscribe": "yes" }
        }),
    )
    .unwrap_err();
    assert_eq!(e3.code, "invalid_input");

    // 4. Non-timer provider
    let e4 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-provider",
            "provider": "local_event",
            "source": { "topic_pattern": "demo.*", "cancel_pending_on_unsubscribe": true }
        }),
    )
    .unwrap_err();
    assert_eq!(e4.code, "invalid_input");

    // 5. Board target (passes board permission check, rejected by self-only guard)
    let e5 = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "bad-board",
            "provider": "timer",
            "targets": [{ "kind": "board", "board": { "machine_id": "synthetic-dev", "board_id": "b-synthetic-test" } }],
            "source": { "kind": "cron", "expr": "*/12 * * * *", "cancel_pending_on_unsubscribe": true }
        }),
    )
    .unwrap_err();
    assert_eq!(e5.code, "invalid_input");

    // Zero subscriptions leaked into DB
    let list = handle_events_tool(&engine, &principal, &caller, &json!({ "action": "list" }))
        .unwrap();
    assert_eq!(list["subscriptions"].as_array().unwrap().len(), 0);

    mock.abort();
    let _ = fs::remove_dir_all(&root);
}
