//! Isolated positive & negative regression tests for:
//! 1. QQ reply routing under `catlink_primary` (new send -> CatLink, valid QQ reply -> original QQ,
//!    missing/wrong-party/cross-host reply rejected, disabled CatLink -> QQ).
//! 2. `communication_events` timer subscription contracts (omitted targets defaults to verified caller,
//!    strict `source.kind` / key validation rejects `source.cron` without DB row creation, invalid targets rejected).
//! 3. QQ channel two-phase connect backoff vs fail-closed semantics:
//!    - NapCat MCP connect refused retries & clears stale session; text-sent + attachment-connect-refused
//!      preserves partial receipt under `unknown` without retrying text!
//!    - Direct OneBot connect refused retries cleanly.
//!    - Cross-machine `FallbackRelayTransport` + `OneBotRelayBackend`: cloud-unsent + OneBot-refused stays
//!      `prepared` (`qq_onebot_unavailable`), while cloud-unknown + OneBot-refused MUST stay `unknown`!

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use comm_core::serve::channels::onebot::OneBotClient;
use comm_core::serve::config::{
    BoardsDeploymentConfig, DeploymentConfig, EventsDeploymentConfig, ServiceConfig,
};
use comm_core::serve::engine::events::handle_events_tool;
use comm_core::serve::engine::messaging::{dispatch_pending_once, handle_send_message};
use comm_core::serve::engine::relay_bridge::{M4RelayBridge, OneBotRelayBackend};
use comm_core::serve::engine::{CoreEngine, RelayBridge};
use comm_core::serve::relay::{
    FallbackPolicy, FallbackRelayTransport, RelayBackend, RelayError, RelayFuture,
    RelayInboundEvent, RelayPeerConfig, RelayPollKind, RelaySendRequest, RelaySendResult,
};
use comm_core::serve::store::{identity_key, CoreStore, StoreIdentity};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

fn temp_dir(prefix: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("comm-core-{prefix}-{}", Uuid::new_v4()));
    fs::create_dir_all(&p).unwrap();
    p
}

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

fn build_qq_routing_engine(catlink_enabled: bool) -> (PathBuf, Arc<CoreEngine>) {
    let root = temp_dir(if catlink_enabled { "qq-reply-cl-on" } else { "qq-reply-cl-off" });
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();

    let mut cfg_val = json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "delivery_timeout_ms": 500,
        "adapters": [
            {
                "id": "napcat-owner-private",
                "kind": "napcat_owner",
                "base_url": "http://127.0.0.1:14599/napcat/mcp",
                "route_key": "owner-private",
                "conversation_id": "core-test"
            }
        ],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-ag-qq-route-0123456789abcdef",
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
        "conversation_routes": []
    });
    if catlink_enabled {
        cfg_val["catlink_outbound"] = json!({
            "base_url": "http://127.0.0.1:19899",
            "bearer_token": "tok-catlink-route-test-0123456789abcdef",
            "timeout_ms": 500,
            "routes": [
                { "binding_id": "owner-private", "mode": "catlink_primary" }
            ]
        });
    }
    let cfg: ServiceConfig = serde_json::from_value(cfg_val).unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir, None).unwrap();
    (root, engine)
}

fn seed_inbound_message(
    engine: &CoreEngine,
    msg_id: &str,
    from: &StoreIdentity,
    to: &StoreIdentity,
    channel: &str,
) {
    let source_key = identity_key(from).unwrap();
    let target_key = identity_key(to).unwrap();
    let del_id = format!("del-seed-{msg_id}");
    let created = "2026-12-12T10:00:00.000Z";
    let msg = json!({
        "message_id": msg_id,
        "source_key": source_key,
        "target_key": target_key,
        "dedupe_key": format!("seed-{msg_id}"),
        "payload_hash": format!("hash-{msg_id}"),
        "principal_id": "seed-inbound",
        "source_identity_version": 2,
        "envelope": {
            "caller": from,
            "origin": { "kind": "human_message", "channel": channel, "source_ref": from.conversation_id },
            "target": to,
            "dedupe_key": format!("seed-{msg_id}"),
            "text": "hello from owner",
            "delivery_policy": "next_model_boundary",
            "reply_required": false
        },
        "created_at": created,
        "delivery_status": "accepted"
    });
    let del = json!({
        "delivery_id": del_id,
        "message_id": msg_id,
        "target_key": target_key,
        "target_snapshot": {
            "machine_id": to.machine_id,
            "host": to.host,
            "surface": to.surface,
            "conversation_id": to.conversation_id,
            "binding_id": "seed-bind",
            "binding_generation": 1,
            "adapter_id": "antigravity-ls"
        },
        "status": "accepted",
        "attempt_count": 1,
        "created_at": created,
        "updated_at": created
    });
    let mut store = engine.lock_store();
    store.stage_message(&msg, &del).unwrap();
}

#[tokio::test]
async fn qq_reply_routes_back_to_qq_under_catlink_primary_while_new_send_uses_catlink() {
    let (root_on, eng_on) = build_qq_routing_engine(true);
    let principal = eng_on.config.principals[0].clone();
    let caller_a = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-1111-4111-8111-111111111111".to_string(),
    };
    let caller_b = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "22222222-2222-4222-8222-222222222222".to_string(),
    };
    let qq_owner = StoreIdentity {
        machine_id: "development".to_string(),
        host: "qq".to_string(),
        surface: "private".to_string(),
        conversation_id: "owner-private".to_string(),
    };
    let catlink_owner = StoreIdentity {
        machine_id: "development".to_string(),
        host: "catlink".to_string(),
        surface: "bridge".to_string(),
        conversation_id: "owner-catlink".to_string(),
    };

    // Seed: (1) valid QQ inbound to caller_a, (2) QQ inbound to caller_b (wrong party), (3) CatLink inbound to caller_a (cross-host)
    seed_inbound_message(&eng_on, "qq-in-for-a", &qq_owner, &caller_a, "qq");
    seed_inbound_message(&eng_on, "qq-in-for-b", &qq_owner, &caller_b, "qq");
    seed_inbound_message(&eng_on, "cl-in-for-a", &catlink_owner, &caller_a, "catlink");

    let qq_target = json!({
        "machine_id": "development",
        "host": "qq",
        "surface": "private",
        "conversation_id": "owner-private",
        "binding_id": "owner-private",
        "binding_generation": 1
    });

    // 1) New send without `in_reply_to` -> MUST route via `catlink-owner:owner-private`
    let new_res = handle_send_message(
        &eng_on,
        &principal,
        &caller_a,
        &json!({
            "target": qq_target,
            "dedupe_key": "route-new-1",
            "text": "fresh proactive notice"
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        new_res["delivery"]["target_snapshot"]["adapter_id"],
        "catlink-owner:owner-private"
    );

    // 2) Valid QQ reply with `in_reply_to` -> MUST preserve original static QQ adapter (`napcat-owner-private`)!
    let reply_res = handle_send_message(
        &eng_on,
        &principal,
        &caller_a,
        &json!({
            "target": qq_target,
            "in_reply_to": "qq-in-for-a",
            "dedupe_key": "route-reply-qq-1",
            "text": "replying back to original QQ window"
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        reply_res["delivery"]["target_snapshot"]["adapter_id"],
        "napcat-owner-private",
        "valid QQ in_reply_to MUST return via original QQ adapter: {reply_res}"
    );

    // 2b) Same contract via `targets: [...]` batch path
    let batch_reply_res = handle_send_message(
        &eng_on,
        &principal,
        &caller_a,
        &json!({
            "targets": [qq_target],
            "in_reply_to": "qq-in-for-a",
            "dedupe_key": "route-batch-reply-qq-1",
            "text": "batch reply to original QQ window"
        }),
    )
    .await
    .unwrap();
    let batch_del_id = batch_reply_res["recipients"][0]["delivery_id"].as_str().unwrap();
    let batch_del = eng_on.lock_store().get_delivery(batch_del_id).unwrap().unwrap();
    assert_eq!(batch_del["target_snapshot"]["adapter_id"], "napcat-owner-private");

    // 3) Negative: nonexistent `in_reply_to` -> MUST reject `reply_not_found`
    let missing_err = handle_send_message(
        &eng_on,
        &principal,
        &caller_a,
        &json!({
            "target": qq_target,
            "in_reply_to": "does-not-exist-999",
            "dedupe_key": "route-missing-reply",
            "text": "should reject"
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(missing_err.code, "reply_not_found");

    // 4) Negative: wrong-party QQ original (`qq-in-for-b` replied by `caller_a`) -> MUST reject `invalid_reply`
    let wrong_party_err = handle_send_message(
        &eng_on,
        &principal,
        &caller_a,
        &json!({
            "target": qq_target,
            "in_reply_to": "qq-in-for-b",
            "dedupe_key": "route-wrong-party",
            "text": "should reject"
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(wrong_party_err.code, "invalid_reply");

    // 5) Negative: cross-host CatLink inbound ID used as `in_reply_to` for QQ target -> MUST reject `invalid_reply`
    let cross_host_err = handle_send_message(
        &eng_on,
        &principal,
        &caller_a,
        &json!({
            "target": qq_target,
            "in_reply_to": "cl-in-for-a",
            "dedupe_key": "route-cross-host",
            "text": "should reject"
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(cross_host_err.code, "invalid_reply");

    // 6) CatLink disabled -> BOTH new send and valid QQ reply route via `napcat-owner-private`
    let (root_off, eng_off) = build_qq_routing_engine(false);
    let principal_off = eng_off.config.principals[0].clone();
    seed_inbound_message(&eng_off, "qq-in-off", &qq_owner, &caller_a, "qq");

    let off_new = handle_send_message(
        &eng_off,
        &principal_off,
        &caller_a,
        &json!({
            "target": qq_target,
            "dedupe_key": "route-off-new",
            "text": "new without catlink"
        }),
    )
    .await
    .unwrap();
    assert_eq!(off_new["delivery"]["target_snapshot"]["adapter_id"], "napcat-owner-private");

    let off_reply = handle_send_message(
        &eng_off,
        &principal_off,
        &caller_a,
        &json!({
            "target": qq_target,
            "in_reply_to": "qq-in-off",
            "dedupe_key": "route-off-reply",
            "text": "reply without catlink"
        }),
    )
    .await
    .unwrap();
    assert_eq!(off_reply["delivery"]["target_snapshot"]["adapter_id"], "napcat-owner-private");

    let _ = fs::remove_dir_all(&root_on);
    let _ = fs::remove_dir_all(&root_off);
}

#[tokio::test]
async fn qq_reply_and_catlink_new_send_isolated_backoff_bidirectional() {
    let cl_token = "tok-catlink-mixed-iso-0123456789abcdef";
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "77777777-7777-4777-8777-777777777777".to_string(),
    };
    let qq_owner = StoreIdentity {
        machine_id: "development".to_string(),
        host: "qq".to_string(),
        surface: "private".to_string(),
        conversation_id: "owner-private".to_string(),
    };
    let qq_target = json!({
        "machine_id": "development",
        "host": "qq",
        "surface": "private",
        "conversation_id": "owner-private",
        "binding_id": "owner-private",
        "binding_generation": 1
    });

    fn spawn_mock_catlink(
        listener: TcpListener,
        seen: Arc<Mutex<Vec<String>>>,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let seen_c = Arc::clone(&seen);
                tokio::spawn(async move {
                    let Ok((_, body)) = read_full_http_request(&mut sock).await else {
                        return;
                    };
                    let req: Value = serde_json::from_slice(&body).unwrap();
                    let mid = req["message_id"].as_str().unwrap().to_string();
                    let did = req["delivery_id"].as_str().unwrap().to_string();
                    seen_c.lock().unwrap().push(did.clone());
                    let resp_body = json!({
                        "status": "accepted",
                        "message_id": mid,
                        "delivery_id": did,
                        "receipt_id": format!("rcpt_cl_{did}"),
                        "persisted_at": "2026-12-12T13:00:00.000Z"
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                });
            }
        })
    }

    fn spawn_mock_napcat_mcp(
        listener: TcpListener,
        seen: Arc<Mutex<Vec<String>>>,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut seq = 2000u64;
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let Ok((_, body)) = read_full_http_request(&mut sock).await else {
                    continue;
                };
                let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                match req["method"].as_str().unwrap_or("") {
                    "initialize" => {
                        let r = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nmcp-session-id: sid-iso\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r}",
                            r.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                    "notifications/initialized" => {
                        let _ = sock
                            .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                    }
                    "tools/call" if req["params"]["name"] == "napcat_owner_alert" => {
                        seq += 1;
                        let dk = req["params"]["arguments"]["dedupe_key"]
                            .as_str()
                            .unwrap_or("")
                            .to_string();
                        seen.lock().unwrap().push(dk);
                        let sc = json!({
                            "ok": true,
                            "sent": true,
                            "verified": true,
                            "statePersisted": true,
                            "messageId": seq.to_string(),
                            "target": { "targetKey": "owner-private" }
                        });
                        let r = json!({ "jsonrpc": "2.0", "id": 2, "result": { "structuredContent": sc } })
                            .to_string();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r}",
                            r.len()
                        );
                        let _ = sock.write_all(resp.as_bytes()).await;
                    }
                    _ => {}
                }
            }
        })
    }

    // =========================================================================
    // Direction A: QQ reply queued FIRST (NapCat MCP DOWN), CatLink new send queued SECOND (CatLink UP)
    // =========================================================================
    let root_a = temp_dir("mixed-iso-dir-a");
    let state_a = root_a.join("state");
    fs::create_dir_all(&state_a).unwrap();

    let probe_qq_a = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let qq_port_a = probe_qq_a.local_addr().unwrap().port();
    drop(probe_qq_a);

    let cl_listener_a = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cl_port_a = cl_listener_a.local_addr().unwrap().port();
    let cl_seen_a: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let cl_srv_a = spawn_mock_catlink(cl_listener_a, Arc::clone(&cl_seen_a));

    let cfg_a: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 500,
        "adapters": [{
            "id": "napcat-owner-private",
            "kind": "napcat_owner",
            "base_url": format!("http://127.0.0.1:{qq_port_a}/napcat/mcp"),
            "route_key": "owner-private",
            "conversation_id": "core-test"
        }],
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-ag-mixed-a-0123456789abcdef",
            "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
            "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
            "allowed_targets": ["owner-private"],
            "allowed_target_scopes": [],
            "origin_kinds": ["agent_message"]
        }],
        "targets": [{
            "machine_id": "development",
            "host": "qq",
            "surface": "private",
            "conversation_id": "owner-private",
            "binding_id": "owner-private",
            "binding_generation": 1,
            "adapter_id": "napcat-owner-private",
            "capabilities": { "next_model_boundary": true, "when_idle": false }
        }],
        "conversation_routes": [],
        "catlink_outbound": {
            "base_url": format!("http://127.0.0.1:{cl_port_a}"),
            "bearer_token": cl_token,
            "timeout_ms": 500,
            "routes": [{ "binding_id": "owner-private", "mode": "catlink_primary" }]
        }
    }))
    .unwrap();
    let eng_a = CoreEngine::build(CoreStore::open(&state_a.join("core.sqlite")).unwrap(), cfg_a, state_a, None).unwrap();
    let p_a = eng_a.config.principals[0].clone();
    seed_inbound_message(&eng_a, "qq-orig-a", &qq_owner, &caller, "qq");

    // Enqueue 2 QQ replies FIRST, then 1 CatLink new send SECOND (all share the SAME DB target_key!)
    let qq_r1 = handle_send_message(&eng_a, &p_a, &caller, &json!({
        "target": qq_target, "in_reply_to": "qq-orig-a", "dedupe_key": "mix-a-qq-1", "text": "qq reply 1"
    })).await.unwrap();
    let qq_d1 = qq_r1["delivery"]["delivery_id"].as_str().unwrap().to_string();
    tokio::time::sleep(Duration::from_millis(10)).await;
    let qq_r2 = handle_send_message(&eng_a, &p_a, &caller, &json!({
        "target": qq_target, "in_reply_to": "qq-orig-a", "dedupe_key": "mix-a-qq-2", "text": "qq reply 2"
    })).await.unwrap();
    let qq_d2 = qq_r2["delivery"]["delivery_id"].as_str().unwrap().to_string();
    tokio::time::sleep(Duration::from_millis(10)).await;
    let cl_r1 = handle_send_message(&eng_a, &p_a, &caller, &json!({
        "target": qq_target, "dedupe_key": "mix-a-cl-1", "text": "healthy catlink send"
    })).await.unwrap();
    let cl_d1 = cl_r1["delivery"]["delivery_id"].as_str().unwrap().to_string();

    // Single pass: QQ probes once & backs off qq_d2, while healthy CatLink MUST accept in the SAME pass!
    dispatch_pending_once(&eng_a).await;
    {
        let st = eng_a.lock_store();
        let d_qq1 = st.get_delivery(&qq_d1).unwrap().unwrap();
        let d_qq2 = st.get_delivery(&qq_d2).unwrap().unwrap();
        let d_cl1 = st.get_delivery(&cl_d1).unwrap().unwrap();
        assert_eq!(d_qq1["status"], "prepared");
        assert_eq!(d_qq1["attempt_count"], 1);
        assert_eq!(d_qq1["error"]["code"], "qq_gateway_unavailable");
        assert_eq!(d_qq2["status"], "prepared");
        assert_eq!(d_qq2["attempt_count"], 0, "second QQ reply must still share QQ channel backoff");
        assert_eq!(d_cl1["status"], "accepted", "healthy CatLink MUST NOT be blocked by broken QQ reply: {d_cl1}");
    }
    assert_eq!(*cl_seen_a.lock().unwrap(), vec![cl_d1.clone()]);

    // Now recover QQ MCP gateway -> ONLY the 2 QQ replies recover; CatLink count stays strictly 1!
    let qq_listener_a = TcpListener::bind(("127.0.0.1", qq_port_a)).await.unwrap();
    let qq_seen_a: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let qq_srv_a = spawn_mock_napcat_mcp(qq_listener_a, Arc::clone(&qq_seen_a));
    let bg_a = eng_a.spawn_background_loops();
    let dl_a = tokio::time::Instant::now() + Duration::from_secs(7);
    loop {
        let ok = {
            let st = eng_a.lock_store();
            st.get_delivery(&qq_d1).unwrap().unwrap()["status"] == "accepted"
                && st.get_delivery(&qq_d2).unwrap().unwrap()["status"] == "accepted"
        };
        if ok {
            break;
        }
        assert!(tokio::time::Instant::now() < dl_a, "timed out waiting for QQ recovery in Direction A");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    eng_a.shutdown.cancel();
    for h in bg_a {
        let _ = h.await;
    }
    assert_eq!(*cl_seen_a.lock().unwrap(), vec![cl_d1.clone()], "CatLink must not receive duplicate sends");
    assert_eq!(
        *qq_seen_a.lock().unwrap(),
        vec![format!("communication-core:{qq_d1}"), format!("communication-core:{qq_d2}")]
    );
    cl_srv_a.abort();
    qq_srv_a.abort();
    let _ = fs::remove_dir_all(&root_a);

    // =========================================================================
    // Direction B: CatLink new send queued FIRST (CatLink DOWN), QQ reply queued SECOND (NapCat MCP UP)
    // =========================================================================
    let root_b = temp_dir("mixed-iso-dir-b");
    let state_b = root_b.join("state");
    fs::create_dir_all(&state_b).unwrap();

    let probe_cl_b = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cl_port_b = probe_cl_b.local_addr().unwrap().port();
    drop(probe_cl_b);

    let qq_listener_b = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let qq_port_b = qq_listener_b.local_addr().unwrap().port();
    let qq_seen_b: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let qq_srv_b = spawn_mock_napcat_mcp(qq_listener_b, Arc::clone(&qq_seen_b));

    let cfg_b: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 500,
        "adapters": [{
            "id": "napcat-owner-private",
            "kind": "napcat_owner",
            "base_url": format!("http://127.0.0.1:{qq_port_b}/napcat/mcp"),
            "route_key": "owner-private",
            "conversation_id": "core-test"
        }],
        "principals": [{
            "id": "authorized-antigravity-host",
            "token": "tok-ag-mixed-b-0123456789abcdef",
            "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
            "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
            "allowed_targets": ["owner-private"],
            "allowed_target_scopes": [],
            "origin_kinds": ["agent_message"]
        }],
        "targets": [{
            "machine_id": "development",
            "host": "qq",
            "surface": "private",
            "conversation_id": "owner-private",
            "binding_id": "owner-private",
            "binding_generation": 1,
            "adapter_id": "napcat-owner-private",
            "capabilities": { "next_model_boundary": true, "when_idle": false }
        }],
        "conversation_routes": [],
        "catlink_outbound": {
            "base_url": format!("http://127.0.0.1:{cl_port_b}"),
            "bearer_token": cl_token,
            "timeout_ms": 500,
            "routes": [{ "binding_id": "owner-private", "mode": "catlink_primary" }]
        }
    }))
    .unwrap();
    let eng_b = CoreEngine::build(CoreStore::open(&state_b.join("core.sqlite")).unwrap(), cfg_b, state_b, None).unwrap();
    let p_b = eng_b.config.principals[0].clone();
    seed_inbound_message(&eng_b, "qq-orig-b", &qq_owner, &caller, "qq");

    // Enqueue 2 CatLink sends FIRST, then 1 QQ reply SECOND
    let cl_b1_res = handle_send_message(&eng_b, &p_b, &caller, &json!({
        "target": qq_target, "dedupe_key": "mix-b-cl-1", "text": "catlink down 1"
    })).await.unwrap();
    let cl_b1 = cl_b1_res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    tokio::time::sleep(Duration::from_millis(10)).await;
    let cl_b2_res = handle_send_message(&eng_b, &p_b, &caller, &json!({
        "target": qq_target, "dedupe_key": "mix-b-cl-2", "text": "catlink down 2"
    })).await.unwrap();
    let cl_b2 = cl_b2_res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    tokio::time::sleep(Duration::from_millis(10)).await;
    let qq_b1_res = handle_send_message(&eng_b, &p_b, &caller, &json!({
        "target": qq_target, "in_reply_to": "qq-orig-b", "dedupe_key": "mix-b-qq-1", "text": "healthy qq reply"
    })).await.unwrap();
    let qq_b1 = qq_b1_res["delivery"]["delivery_id"].as_str().unwrap().to_string();

    // Single pass: CatLink probes once & backs off cl_b2, while healthy QQ reply MUST accept in the SAME pass!
    dispatch_pending_once(&eng_b).await;
    {
        let st = eng_b.lock_store();
        let d_c1 = st.get_delivery(&cl_b1).unwrap().unwrap();
        let d_c2 = st.get_delivery(&cl_b2).unwrap().unwrap();
        let d_q1 = st.get_delivery(&qq_b1).unwrap().unwrap();
        assert_eq!(d_c1["status"], "prepared");
        assert_eq!(d_c1["attempt_count"], 1);
        assert_eq!(d_c1["error"]["code"], "catlink_bridge_unavailable");
        assert_eq!(d_c2["status"], "prepared");
        assert_eq!(d_c2["attempt_count"], 0, "second CatLink send must still share CatLink channel backoff");
        assert_eq!(d_q1["status"], "accepted", "healthy QQ reply MUST NOT be blocked by broken CatLink: {d_q1}");
    }
    assert_eq!(*qq_seen_b.lock().unwrap(), vec![format!("communication-core:{qq_b1}")]);

    // Now recover CatLink bridge -> ONLY the 2 CatLink sends recover; QQ count stays strictly 1!
    let cl_listener_b = TcpListener::bind(("127.0.0.1", cl_port_b)).await.unwrap();
    let cl_seen_b: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let cl_srv_b = spawn_mock_catlink(cl_listener_b, Arc::clone(&cl_seen_b));
    let bg_b = eng_b.spawn_background_loops();
    let dl_b = tokio::time::Instant::now() + Duration::from_secs(7);
    loop {
        let ok = {
            let st = eng_b.lock_store();
            st.get_delivery(&cl_b1).unwrap().unwrap()["status"] == "accepted"
                && st.get_delivery(&cl_b2).unwrap().unwrap()["status"] == "accepted"
        };
        if ok {
            break;
        }
        assert!(tokio::time::Instant::now() < dl_b, "timed out waiting for CatLink recovery in Direction B");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    eng_b.shutdown.cancel();
    for h in bg_b {
        let _ = h.await;
    }
    assert_eq!(*qq_seen_b.lock().unwrap(), vec![format!("communication-core:{qq_b1}")], "QQ must not receive duplicate sends");
    assert_eq!(*cl_seen_b.lock().unwrap(), vec![cl_b1.clone(), cl_b2.clone()]);
    qq_srv_b.abort();
    cl_srv_b.abort();
    let _ = fs::remove_dir_all(&root_b);
}

#[tokio::test]
async fn events_timer_omitted_targets_and_strict_source_shape_contract() {
    let root = temp_dir("events-timer-contract");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 500,
        "adapters": [],
        "principals": [
            {
                "id": "restricted-ag-principal",
                "token": "tok-restricted-events-0123456789",
                "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
                "allowed_targets": [],
                "allowed_target_scopes": [
                    { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
                ],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [],
        "conversation_routes": []
    }))
    .unwrap();

    let deployment = DeploymentConfig {
        boards: Some(BoardsDeploymentConfig {
            enabled: true,
            principal_ids: vec!["restricted-ag-principal".to_string()],
            super_admin_identities: vec![],
            allowed_upload_roots: vec![],
            peer_machine_ids: vec![],
            file_bundle_peers: vec![],
            auto_notify_local_members: false,
            notify_interval_ms: 15_000,
        }),
        events: Some(EventsDeploymentConfig {
            enabled: true,
            principal_ids: vec!["restricted-ag-principal".to_string()],
            allowed_file_roots: vec![],
        }),
        cloud_relay: None,
        text_relay: None,
        qq_offline_alert: None,
        antigravity_recovery: None,
    };

    let engine = CoreEngine::build(store, cfg, state_dir, Some(deployment)).unwrap();
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_string(),
    };
    let owner_key = identity_key(&caller).unwrap();

    let count_subs = || -> usize {
        engine
            .lock_store()
            .list_event_subscriptions(&owner_key, None, 100, None)
            .unwrap()
            .subscriptions
            .len()
    };

    // 1) Negative timer shapes: MUST ALL reject with `invalid_input` and leave 0 rows in SQLite!
    for (label, bad_source) in [
        ("legacy_source_cron_without_kind", json!({ "cron": "*/15 * * * *" })),
        ("cron_kind_with_wrong_cron_key", json!({ "kind": "cron", "cron": "*/15 * * * *" })),
        ("cron_kind_missing_expr", json!({ "kind": "cron" })),
        ("cron_kind_invalid_expr", json!({ "kind": "cron", "expr": "not a cron" })),
        ("interval_missing_seconds", json!({ "kind": "interval" })),
        ("interval_too_small", json!({ "kind": "interval", "interval_sec": 2 })),
        ("once_missing_at_and_delay", json!({ "kind": "once" })),
        ("once_with_unexpected_cron_key", json!({ "kind": "once", "at": "2026-12-20T00:00:00Z", "cron": "* * * * *" })),
        ("once_non_ascii_timezone_5bytes", json!({ "kind": "once", "at": "2026-12-20T00:00:00Z", "timezone": "+中:" })),
        ("once_non_ascii_timezone_6bytes", json!({ "kind": "once", "at": "2026-12-20T00:00:00Z", "timezone": "+中12" })),
        ("cron_non_ascii_timezone_5bytes", json!({ "kind": "cron", "expr": "*/15 * * * *", "timezone": "+中:" })),
        ("cron_non_ascii_timezone_6bytes", json!({ "kind": "cron", "expr": "*/15 * * * *", "timezone": "+中12" })),
        ("unknown_kind", json!({ "kind": "daily" })),
    ] {
        let err = handle_events_tool(
            &engine,
            &principal,
            &caller,
            &json!({
                "action": "subscribe",
                "alias": format!("bad-{label}"),
                "provider": "timer",
                "source": bad_source
            }),
        )
        .unwrap_err();
        assert_eq!(err.code, "invalid_input", "case {label} must reject invalid_input, got: {err:?}");
        assert_eq!(count_subs(), 0, "rejected case {label} must not persist any DB row");
    }

    // 2) Negative explicit targets: empty/null, human QQ window, remote machine, malformed UUID, unauthorized codex host
    for (label, bad_targets, expected_code) in [
        ("empty_array", json!([]), "invalid_input"),
        ("explicit_null", Value::Null, "invalid_input"),
        (
            "qq_human_window",
            json!([{ "machine_id": "development", "host": "qq", "surface": "private", "conversation_id": "owner-private" }]),
            "invalid_input",
        ),
        (
            "remote_machine_conv",
            json!([{ "machine_id": "training", "host": "antigravity", "surface": "desktop", "conversation_id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }]),
            "invalid_input",
        ),
        (
            "malformed_37char_uuid",
            json!([{ "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "11111111-2222-3333-4444-5555555555550" }]),
            "invalid_input",
        ),
        (
            "unauthorized_codex_scope",
            json!([{ "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": "019a0000-0000-7000-8000-000000000001" }]),
            "forbidden",
        ),
    ] {
        let err = handle_events_tool(
            &engine,
            &principal,
            &caller,
            &json!({
                "action": "subscribe",
                "alias": format!("bad-target-{label}"),
                "provider": "timer",
                "source": { "kind": "cron", "expr": "*/15 * * * *", "timezone": "Asia/Shanghai" },
                "targets": bad_targets
            }),
        )
        .unwrap_err();
        assert_eq!(err.code, expected_code, "target case {label} expected {expected_code}, got: {err:?}");
        assert_eq!(count_subs(), 0, "rejected target case {label} must not persist any DB row");
    }

    // 3) Positive: omitting `targets` succeeds and defaults to authenticated `caller`!
    let cron_ok = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "cron-omitted-targets",
            "provider": "timer",
            "source": { "kind": "cron", "expr": "*/15 * * * *", "timezone": "Asia/Shanghai" }
        }),
    )
    .unwrap();
    let cron_targets = cron_ok["subscription"]["targets"].as_array().unwrap();
    assert_eq!(cron_targets.len(), 1);
    assert_eq!(cron_targets[0]["identity"]["conversation_id"], caller.conversation_id);
    assert_eq!(cron_targets[0]["identity"]["host"], "antigravity");

    // 4) Positive: explicit `once` and explicit `interval` with explicit `interval_sec`
    let once_ok = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "once-ok",
            "provider": "timer",
            "source": { "kind": "once", "at": "2026-12-20T08:00:00+08:00" }
        }),
    )
    .unwrap();
    assert_eq!(once_ok["subscription"]["source"]["kind"], "once");

    let interval_ok = handle_events_tool(
        &engine,
        &principal,
        &caller,
        &json!({
            "action": "subscribe",
            "alias": "interval-ok",
            "provider": "timer",
            "source": { "kind": "interval", "interval_sec": 30 }
        }),
    )
    .unwrap();
    assert_eq!(interval_ok["subscription"]["source"]["kind"], "interval");
    assert_eq!(count_subs(), 3);

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn qq_napcat_mcp_connect_refused_retries_and_partial_attachment_preserves_evidence() {
    // 1) Reserve an unused loopback port simulating NapCat MCP gateway restart outage
    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mcp_port = probe.local_addr().unwrap().port();
    drop(probe);

    let root = temp_dir("qq-mcp-retry-partial");
    let state_dir = root.join("state");
    let att_dir = root.join("qq-outgoing");
    fs::create_dir_all(&state_dir).unwrap();
    fs::create_dir_all(&att_dir).unwrap();
    let att_file = att_dir.join("report.txt");
    fs::write(&att_file, b"qq attachment content").unwrap();

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 2000,
        "adapters": [
            {
                "id": "napcat-owner-private",
                "kind": "napcat_owner",
                "base_url": format!("http://127.0.0.1:{mcp_port}/napcat/mcp"),
                "route_key": "owner-private",
                "conversation_id": "core-test",
                "allowed_attachment_roots": [att_dir.to_string_lossy()]
            }
        ],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-ag-qq-mcp-0123456789abcdef",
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
        "conversation_routes": []
    }))
    .unwrap();

    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir.clone(), None).unwrap();
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "33333333-3333-4333-8333-333333333333".to_string(),
    };
    let qq_target = json!({
        "machine_id": "development",
        "host": "qq",
        "surface": "private",
        "conversation_id": "owner-private",
        "binding_id": "owner-private",
        "binding_generation": 1
    });

    // Enqueue 2 messages while NapCat MCP gateway port is DOWN
    let r1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": qq_target, "dedupe_key": "qq-down-1", "text": "first during mcp restart" }),
    )
    .await
    .unwrap();
    let d1_id = r1["delivery"]["delivery_id"].as_str().unwrap().to_string();
    tokio::time::sleep(Duration::from_millis(15)).await;
    let r2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": qq_target, "dedupe_key": "qq-down-2", "text": "second during mcp restart" }),
    )
    .await
    .unwrap();
    let d2_id = r2["delivery"]["delivery_id"].as_str().unwrap().to_string();

    dispatch_pending_once(&engine).await;
    {
        let store = engine.lock_store();
        let d1 = store.get_delivery(&d1_id).unwrap().unwrap();
        let d2 = store.get_delivery(&d2_id).unwrap().unwrap();
        assert_eq!(d1["status"], "prepared", "connect refused must keep prepared: {d1}");
        assert_eq!(d1["error"]["code"], "qq_gateway_unavailable");
        assert_eq!(d1["attempt_count"], 1);
        assert_eq!(d2["status"], "prepared");
        assert_eq!(d2["attempt_count"], 0, "shared target backoff must protect d2");
    }

    // Bring up mock NapCat MCP gateway on the exact same port!
    let alert_dedupes: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let listener = TcpListener::bind(("127.0.0.1", mcp_port)).await.unwrap();
    let alert_srv = Arc::clone(&alert_dedupes);
    let stop_after_next_alert = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_srv = Arc::clone(&stop_after_next_alert);

    let mock_mcp = tokio::spawn(async move {
        let mut msg_seq = 1000u64;
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let Ok((_, body)) = read_full_http_request(&mut sock).await else {
                continue;
            };
            let req_json: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let method = req_json["method"].as_str().unwrap_or("");
            if method == "initialize" {
                let r = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nmcp-session-id: sid-recovered\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r}",
                    r.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                continue;
            }
            if method == "notifications/initialized" {
                let _ = sock
                    .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
                continue;
            }
            if method == "tools/call" && req_json["params"]["name"] == "napcat_owner_alert" {
                msg_seq += 1;
                let dk = req_json["params"]["arguments"]["dedupe_key"]
                    .as_str()
                    .unwrap_or("")
                    .to_string();
                alert_srv.lock().unwrap().push(dk);
                let sc = json!({
                    "ok": true,
                    "sent": true,
                    "verified": true,
                    "statePersisted": true,
                    "messageId": msg_seq.to_string(),
                    "target": { "targetKey": "owner-private" }
                });
                let r = json!({ "jsonrpc": "2.0", "id": 2, "result": { "structuredContent": sc } }).to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r}",
                    r.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                drop(sock);
                if stop_srv.swap(false, Ordering::SeqCst) {
                    // Drop listener immediately AFTER text accepted so subsequent attachment call hits ECONNREFUSED!
                    drop(listener);
                    break;
                }
            }
        }
    });

    // Wait for background dispatcher to auto-recover both queued messages in FIFO order
    let bg = engine.spawn_background_loops();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(7);
    loop {
        let done = {
            let store = engine.lock_store();
            store.get_delivery(&d1_id).unwrap().unwrap()["status"] == "accepted"
                && store.get_delivery(&d2_id).unwrap().unwrap()["status"] == "accepted"
        };
        if done {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for QQ MCP recovery");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    engine.shutdown.cancel();
    for h in bg {
        let _ = h.await;
    }
    assert_eq!(
        *alert_dedupes.lock().unwrap(),
        vec![format!("communication-core:{d1_id}"), format!("communication-core:{d2_id}")]
    );

    // 2) Negative/Fail-Closed partial-delivery check:
    //    Text succeeds on NapCat MCP, THEN gateway dies BEFORE attachment connect (GatewayUnavailable).
    //    Whole delivery MUST become `unknown` with preserved partial receipt (NEVER retried as `prepared`!).
    stop_after_next_alert.store(true, Ordering::SeqCst);
    let store2 = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let engine2 = CoreEngine::build(store2, (*engine.config).clone(), state_dir, None).unwrap();
    let r3 = handle_send_message(
        &engine2,
        &principal,
        &caller,
        &json!({
            "target": qq_target,
            "dedupe_key": "qq-partial-att-fail",
            "text": "text succeeds then attachment connect refused",
            "attachment_refs": [att_file.to_string_lossy()]
        }),
    )
    .await
    .unwrap();
    let d3_id = r3["delivery"]["delivery_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine2).await;

    let d3 = engine2.lock_store().get_delivery(&d3_id).unwrap().unwrap();
    assert_eq!(
        d3["status"], "unknown",
        "after text succeeded, attachment connect failure MUST stay unknown (never retry text!): {d3}"
    );
    assert_eq!(d3["error"]["code"], "owner_attachment_receipt_unconfirmed");
    assert_eq!(d3["evidence"]["evidence"]["partial_delivery"], true);
    assert_eq!(d3["evidence"]["evidence"]["native_receipt"]["message_id"], "1003");
    assert_eq!(alert_dedupes.lock().unwrap().len(), 3, "text alert must have been sent exactly once");

    let _ = mock_mcp.await;
    let _ = fs::remove_dir_all(&root);
}

struct StubCloudPrimary {
    fail_unknown: bool,
}

impl RelayBackend for StubCloudPrimary {
    fn send<'call>(
        &'call self,
        _request: &'call RelaySendRequest,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        let fail_unknown = self.fail_unknown;
        Box::pin(async move {
            if fail_unknown {
                Err(RelayError::new("CLOUD_STREAM_RESET", "cloud dropped after write").unknown())
            } else {
                Err(RelayError::new("NO_ACTIVE_CLOUD_NODES", "cloud offline before send").before_send())
            }
        })
    }

    fn poll<'call>(
        &'call self,
        _kind: RelayPollKind,
        _cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Vec<RelayInboundEvent>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn acknowledge<'call>(
        &'call self,
        _event: &'call RelayInboundEvent,
    ) -> RelayFuture<'call, ()> {
        Box::pin(async { Ok(()) })
    }

    fn healthy(&self) -> bool {
        true
    }

    fn diagnostics(&self) -> Value {
        json!({ "kind": "stub_cloud_primary", "fail_unknown": self.fail_unknown })
    }

    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn onebot_direct_and_fallback_relay_known_unsent_vs_cloud_unknown_invariants() {
    // 1) Reserve a closed loopback port for OneBot
    let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let onebot_port = probe.local_addr().unwrap().port();
    drop(probe);

    let root = temp_dir("onebot-direct-and-fallback");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();

    // Part A: Direct OneBot QQ target retries cleanly when port is down -> recovers when port comes up
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 500,
        "adapters": [
            {
                "id": "onebot-direct",
                "kind": "napcat_owner",
                "base_url": format!("http://127.0.0.1:{onebot_port}"),
                "access_token": "ob-tok-1"
            }
        ],
        "principals": [
            {
                "id": "p-ag",
                "token": "tok-ag-onebot-0123456789",
                "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                "allowed_targets": ["qq-group"],
                "allowed_target_scopes": [
                    { "machine_id": "training", "host": "antigravity", "surface": "desktop" }
                ],
                "origin_kinds": ["agent_message"]
            }
        ],
        "targets": [
            {
                "machine_id": "development",
                "host": "qq",
                "surface": "group",
                "conversation_id": "owner-members-10001",
                "binding_id": "qq-group",
                "binding_generation": 1,
                "adapter_id": "onebot-direct",
                "capabilities": { "next_model_boundary": true, "when_idle": false }
            }
        ],
        "conversation_routes": []
    }))
    .unwrap();

    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir.clone(), None).unwrap();
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "44444444-4444-4444-8444-444444444444".to_string(),
    };

    let direct_res = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": {
                "machine_id": "development",
                "host": "qq",
                "surface": "group",
                "conversation_id": "owner-members-10001",
                "binding_id": "qq-group",
                "binding_generation": 1
            },
            "dedupe_key": "ob-direct-down",
            "text": "onebot direct outage test"
        }),
    )
    .await
    .unwrap();
    let direct_del_id = direct_res["delivery"]["delivery_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    {
        let d = engine.lock_store().get_delivery(&direct_del_id).unwrap().unwrap();
        assert_eq!(d["status"], "prepared", "direct OneBot connect refused must stay prepared: {d}");
        assert_eq!(d["error"]["code"], "qq_gateway_unavailable");
    }

    // Part B: Cross-machine FallbackRelayTransport with real OneBotRelayBackend on closed port
    //   B1) Cloud definite unsent + OneBot connect refused -> `prepared` with `qq_onebot_unavailable`!
    let peers = vec![RelayPeerConfig {
        machine_id: "training".to_string(),
        peer_id: "training".to_string(),
        group_id: "999".to_string(),
        sender_account: "10000".to_string(),
        relay_key: "test-relay-key".to_string(),
        route_generation: 1,
        channel: "qq".to_string(),
    }];
    let ob_client =
        OneBotClient::new(&format!("http://127.0.0.1:{onebot_port}"), "ob-tok-1", 400).unwrap();
    let fallback_backend = Arc::new(OneBotRelayBackend::new(
        "development".to_string(),
        ob_client,
        peers,
    ));

    let fb_unsent = Arc::new(
        FallbackRelayTransport::with_policy(
            Arc::new(StubCloudPrimary { fail_unknown: false }),
            Some(Arc::clone(&fallback_backend) as Arc<dyn RelayBackend>),
            FallbackPolicy::default(),
        )
        .unwrap(),
    );
    let bridge_unsent = M4RelayBridge::new(
        Arc::clone(&fb_unsent),
        "development".to_string(),
        vec!["training".to_string()],
        CancellationToken::new(),
    );
    engine.attach_relay_bridge(Arc::clone(&bridge_unsent) as Arc<dyn RelayBridge>);

    let remote_target = json!({
        "machine_id": "training",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "55555555-5555-4555-8555-555555555555"
    });
    let r_unsent = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": remote_target,
            "dedupe_key": "relay-both-unsent",
            "text": "cloud unsent + onebot connect refused"
        }),
    )
    .await
    .unwrap();
    let d_unsent_id = r_unsent["delivery"]["delivery_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    {
        let d = engine.lock_store().get_delivery(&d_unsent_id).unwrap().unwrap();
        assert_eq!(
            d["status"], "prepared",
            "cloud definite-unsent + OneBot connect-refused must stay prepared: {d}"
        );
        assert_eq!(d["error"]["code"], "qq_onebot_unavailable");
    }

    //   B2) Cloud UNKNOWN + OneBot connect refused -> MUST NEVER be overwritten to unsent/prepared!
    //   B2a) Idempotent op (`board_delta`) enters QQ fallback after cloud unknown, yet `FallbackRelayTransport`
    //        MUST keep `known_unsent == false` even when OneBot returns `before_send`!
    let fb_unknown_idemp = Arc::new(
        FallbackRelayTransport::with_policy(
            Arc::new(StubCloudPrimary { fail_unknown: true }),
            Some(Arc::clone(&fallback_backend) as Arc<dyn RelayBackend>),
            FallbackPolicy::default(),
        )
        .unwrap(),
    );
    let idemp_err = fb_unknown_idemp
        .send(
            &RelaySendRequest {
                target_machine: "training".to_string(),
                op: "board_delta".to_string(),
                dedupe_key: "idemp-cloud-unknown".to_string(),
                source: "core/system/development".to_string(),
                recipients: vec![json!("core/system/dispatcher")],
                in_reply_to: None,
                body: "{}".to_string(),
                meta: json!({}),
                attachments: vec![],
            },
            &CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert!(
        !idemp_err.known_unsent(),
        "cloud unknown MUST NOT be downgraded to known_unsent by OneBot connect failure: {idemp_err:?}"
    );

    //   B2b) Non-idempotent `message` on a fresh un-cooled transport hits cloud unknown -> MUST stay terminal `unknown`!
    let fb_unknown_msg = Arc::new(
        FallbackRelayTransport::with_policy(
            Arc::new(StubCloudPrimary { fail_unknown: true }),
            Some(fallback_backend as Arc<dyn RelayBackend>),
            FallbackPolicy::default(),
        )
        .unwrap(),
    );
    let bridge_unknown = M4RelayBridge::new(
        Arc::clone(&fb_unknown_msg),
        "development".to_string(),
        vec!["training".to_string()],
        CancellationToken::new(),
    );
    engine.attach_relay_bridge(Arc::clone(&bridge_unknown) as Arc<dyn RelayBridge>);
    let remote_target_b2 = json!({
        "machine_id": "training",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "66666666-6666-4666-8666-666666666666"
    });
    let r_unk = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": remote_target_b2,
            "dedupe_key": "relay-cloud-unknown",
            "text": "cloud unknown must stay unknown"
        }),
    )
    .await
    .unwrap();
    let d_unk_id = r_unk["delivery"]["delivery_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    {
        let d = engine.lock_store().get_delivery(&d_unk_id).unwrap().unwrap();
        assert_eq!(d["status"], "unknown", "cloud unknown must remain terminal unknown: {d}");
        assert_eq!(d["error"]["code"], "relay_provider_error");
    }

    // Part C: Bring up mock OneBot on `onebot_port` and confirm Part A's direct QQ message recovers to `accepted`!
    let listener = TcpListener::bind(("127.0.0.1", onebot_port)).await.unwrap();
    let mock_ob = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let _ = read_full_http_request(&mut sock).await;
            let body = r#"{"status":"ok","retcode":0,"data":{"message_id":778899}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });
    let bg = engine.spawn_background_loops();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(7);
    loop {
        let st = engine.lock_store().get_delivery(&direct_del_id).unwrap().unwrap()["status"]
            .as_str()
            .unwrap_or("")
            .to_string();
        if st == "accepted" {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "timed out waiting for direct OneBot recovery");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    engine.shutdown.cancel();
    for h in bg {
        let _ = h.await;
    }
    let _ = mock_ob.await;

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn napcat_mcp_init_and_notification_rpc_errors_redact_raw_payload_in_delivery_and_alert() {
    let root = temp_dir("napcat-rpc-redact");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();

    let mcp_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mcp_port = mcp_listener.local_addr().unwrap().port();
    let business_tool_calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = Arc::clone(&business_tool_calls);

    const INIT_TRANSIENT_MARKER: &str = "LEAK_INIT_TRANSIENT_TOKEN_771";
    const NOTIF_TRANSIENT_MARKER: &str = "LEAK_NOTIF_TRANSIENT_TOKEN_772";
    const INIT_PERM_MARKER: &str = "LEAK_INIT_PERM_TOKEN_773";
    const NOTIF_PERM_MARKER: &str = "LEAK_NOTIF_PERM_TOKEN_774";

    let srv = tokio::spawn(async move {
        // 1) initialize -> HTTP 200 transient RPC error (-32000) with sensitive marker
        {
            let (mut s, _) = mcp_listener.accept().await.unwrap();
            let (_, b) = read_full_http_request(&mut s).await.unwrap();
            let j: Value = serde_json::from_slice(&b).unwrap();
            if j["method"] == "tools/call" {
                calls_srv.fetch_add(1, Ordering::SeqCst);
            }
            assert_eq!(j["method"], "initialize");
            let r = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "error": {
                    "code": -32000,
                    "message": INIT_TRANSIENT_MARKER,
                    "data": { "raw": INIT_TRANSIENT_MARKER }
                }
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r}",
                r.len()
            );
            let _ = s.write_all(resp.as_bytes()).await;
        }
        // 2) initialize OK + notifications/initialized -> HTTP 200 transient RPC error (-32002) with marker
        {
            let (mut s1, _) = mcp_listener.accept().await.unwrap();
            let (_, b1) = read_full_http_request(&mut s1).await.unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&b1).unwrap()["method"], "initialize");
            let r1 = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}"#;
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nmcp-session-id: sid-t2\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r1}",
                r1.len()
            );
            let _ = s1.write_all(resp1.as_bytes()).await;
            drop(s1);

            let (mut s2, _) = mcp_listener.accept().await.unwrap();
            let (_, b2) = read_full_http_request(&mut s2).await.unwrap();
            let j2: Value = serde_json::from_slice(&b2).unwrap();
            if j2["method"] == "tools/call" {
                calls_srv.fetch_add(1, Ordering::SeqCst);
            }
            assert_eq!(j2["method"], "notifications/initialized");
            let r2 = json!({
                "jsonrpc": "2.0",
                "error": {
                    "code": -32002,
                    "message": NOTIF_TRANSIENT_MARKER,
                    "data": NOTIF_TRANSIENT_MARKER
                }
            })
            .to_string();
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r2}",
                r2.len()
            );
            let _ = s2.write_all(resp2.as_bytes()).await;
        }
        // 3) initialize -> HTTP 200 deterministic RPC error (-32602) with marker
        {
            let (mut s, _) = mcp_listener.accept().await.unwrap();
            let (_, b) = read_full_http_request(&mut s).await.unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&b).unwrap()["method"], "initialize");
            let r = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "error": {
                    "code": -32602,
                    "message": INIT_PERM_MARKER,
                    "extra": INIT_PERM_MARKER
                }
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r}",
                r.len()
            );
            let _ = s.write_all(resp.as_bytes()).await;
        }
        // 4) initialize OK + notifications/initialized -> HTTP 200 deterministic RPC error (-32600) with marker
        {
            let (mut s1, _) = mcp_listener.accept().await.unwrap();
            let (_, b1) = read_full_http_request(&mut s1).await.unwrap();
            assert_eq!(serde_json::from_slice::<Value>(&b1).unwrap()["method"], "initialize");
            let r1 = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}"#;
            let resp1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nmcp-session-id: sid-p2\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r1}",
                r1.len()
            );
            let _ = s1.write_all(resp1.as_bytes()).await;
            drop(s1);

            let (mut s2, _) = mcp_listener.accept().await.unwrap();
            let (_, b2) = read_full_http_request(&mut s2).await.unwrap();
            let j2: Value = serde_json::from_slice(&b2).unwrap();
            if j2["method"] == "tools/call" {
                calls_srv.fetch_add(1, Ordering::SeqCst);
            }
            assert_eq!(j2["method"], "notifications/initialized");
            let r2 = json!({
                "jsonrpc": "2.0",
                "error": {
                    "code": -32600,
                    "message": NOTIF_PERM_MARKER,
                    "data": { "secret": NOTIF_PERM_MARKER }
                }
            })
            .to_string();
            let resp2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{r2}",
                r2.len()
            );
            let _ = s2.write_all(resp2.as_bytes()).await;
        }
    });

    let cfg: ServiceConfig = serde_json::from_value(json!({
        "host": "127.0.0.1",
        "port": 0,
        "local_machine_id": "development",
        "delivery_timeout_ms": 3000,
        "adapters": [
            {
                "id": "napcat-owner-private",
                "kind": "napcat_owner",
                "base_url": format!("http://127.0.0.1:{mcp_port}/napcat/mcp"),
                "route_key": "owner-private",
                "conversation_id": "conv-owner-priv"
            }
        ],
        "conversation_routes": [
            {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "adapter_id": "antigravity-ls",
                "capabilities": { "next_model_boundary": true, "when_idle": true }
            }
        ],
        "targets": [
            {
                "binding_id": "qq-owner-private",
                "binding_generation": 1,
                "machine_id": "development",
                "host": "qq",
                "surface": "private",
                "conversation_id": "owner-private",
                "adapter_id": "napcat-owner-private",
                "capabilities": { "next_model_boundary": false, "when_idle": true }
            }
        ],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok_ag_redaction_test_0000000001",
                "identity": {
                    "machine_id": "development",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
                },
                "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                "allowed_targets": ["qq-owner-private"],
                "allowed_target_scopes": [{ "machine_id": "development", "host": "antigravity", "surface": "desktop" }],
                "origin_kinds": ["agent_message"],
                "can_query_status": true
            }
        ]
    }))
    .unwrap();

    let alert_target = json!({
        "machine_id": "development",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
    });
    let dep: DeploymentConfig = serde_json::from_value(json!({
        "qqOfflineAlert": {
            "enabled": true,
            "failureThreshold": 1,
            "minOfflineDurationMs": 0,
            "durationFailureFloor": 1,
            "alertCooldownMs": 0,
            "principalId": "authorized-antigravity-host",
            "caller": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
            },
            "target": alert_target
        }
    }))
    .unwrap();

    let engine = CoreEngine::build(store, cfg, state_dir, Some(dep)).unwrap();
    let principal = engine.config.principals[0].clone();
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_string(),
    };
    let qq_target = json!({
        "machine_id": "development",
        "host": "qq",
        "surface": "private",
        "conversation_id": "owner-private"
    });

    // Step 1: transient initialize RPC error (-32000) -> delivery stays prepared + offline alert spawned; NEITHER contains marker!
    let r1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": qq_target, "dedupe_key": "redact-t1", "text": "msg1" }),
    )
    .await
    .unwrap();
    let d1_id = r1["delivery"]["delivery_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    {
        let d1 = engine.lock_store().get_delivery(&d1_id).unwrap().unwrap();
        assert_eq!(d1["status"], "prepared", "transient init RPC error must stay prepared: {d1}");
        assert_eq!(d1["error"]["code"], "qq_gateway_unavailable");
        let msg = d1["error"]["message"].as_str().unwrap_or("");
        assert!(msg.contains("code=-32000"), "expected numeric RPC code in delivery error: {msg}");
        assert!(!msg.contains(INIT_TRANSIENT_MARKER), "delivery error leaked raw init marker: {msg}");
    }
    // Wait briefly for the spawned `maybe_spawn_qq_offline_alert` task to persist alert #1
    let mut alert1_text = String::new();
    for _ in 0..30 {
        let msgs = engine
            .lock_store()
            .list_deliveries(Some(&["prepared"]), 50, None)
            .unwrap();
        for del in msgs {
            let mid = del["message_id"].as_str().unwrap_or("");
            if let Some(m) = engine.lock_store().get_message(mid).unwrap() {
                let dk = m.pointer("/envelope/dedupe_key").and_then(Value::as_str).unwrap_or("");
                if dk.starts_with("qq-offline-alert:1:") {
                    alert1_text = m.pointer("/envelope/text").and_then(Value::as_str).unwrap_or("").to_string();
                    break;
                }
            }
        }
        if !alert1_text.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(!alert1_text.is_empty(), "expected qq-offline-alert #1 to be persisted");
    assert!(alert1_text.contains("code=-32000"), "alert #1 should include numeric RPC code: {alert1_text}");
    assert!(!alert1_text.contains(INIT_TRANSIENT_MARKER), "alert #1 leaked raw init marker: {alert1_text}");

    // Step 2: transient notifications/initialized RPC error (-32002) -> delivery error + alert #2 must NOT contain marker!
    engine.clear_delivery_backoff(&d1_id);
    engine.clear_target_unavailable_backoff(
        "[\"development\",\"qq\",\"private\",\"owner-private\"]#adapter:napcat-owner-private",
    );
    dispatch_pending_once(&engine).await;
    {
        let d1 = engine.lock_store().get_delivery(&d1_id).unwrap().unwrap();
        assert_eq!(d1["status"], "prepared", "transient notif RPC error must stay prepared: {d1}");
        assert_eq!(d1["error"]["code"], "qq_gateway_unavailable");
        let msg = d1["error"]["message"].as_str().unwrap_or("");
        assert!(msg.contains("code=-32002"), "expected numeric RPC code in delivery error: {msg}");
        assert!(!msg.contains(NOTIF_TRANSIENT_MARKER), "delivery error leaked raw notif marker: {msg}");
    }
    let mut alert2_text = String::new();
    for _ in 0..30 {
        let msgs = engine
            .lock_store()
            .list_deliveries(Some(&["prepared"]), 50, None)
            .unwrap();
        for del in msgs {
            let mid = del["message_id"].as_str().unwrap_or("");
            if let Some(m) = engine.lock_store().get_message(mid).unwrap() {
                let dk = m.pointer("/envelope/dedupe_key").and_then(Value::as_str).unwrap_or("");
                if dk.starts_with("qq-offline-alert:2:") {
                    alert2_text = m.pointer("/envelope/text").and_then(Value::as_str).unwrap_or("").to_string();
                    break;
                }
            }
        }
        if !alert2_text.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(!alert2_text.is_empty(), "expected qq-offline-alert #2 to be persisted");
    assert!(alert2_text.contains("code=-32002"), "alert #2 should include numeric RPC code: {alert2_text}");
    assert!(!alert2_text.contains(NOTIF_TRANSIENT_MARKER), "alert #2 leaked raw notif marker: {alert2_text}");

    // Step 3: deterministic initialize RPC error (-32602) -> failed_before_send, delivery error must NOT contain marker!
    engine.clear_target_unavailable_backoff(
        "[\"development\",\"qq\",\"private\",\"owner-private\"]#adapter:napcat-owner-private",
    );
    let r3 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": qq_target, "dedupe_key": "redact-p1", "text": "msg3" }),
    )
    .await
    .unwrap();
    let d3_id = r3["delivery"]["delivery_id"].as_str().unwrap().to_string();
    // Keep d1 backed off so only d3 runs in step 3
    dispatch_pending_once(&engine).await;
    {
        let d3 = engine.lock_store().get_delivery(&d3_id).unwrap().unwrap();
        assert_eq!(d3["status"], "failed_before_send", "deterministic init RPC error must terminate failed_before_send: {d3}");
        assert_eq!(d3["error"]["code"], "qq_config_invalid");
        let msg = d3["error"]["message"].as_str().unwrap_or("");
        assert!(msg.contains("code=-32602"), "expected numeric RPC code: {msg}");
        assert!(!msg.contains(INIT_PERM_MARKER), "permanent init error leaked raw marker: {msg}");
    }

    // Step 4: deterministic notifications/initialized RPC error (-32600) -> failed_before_send, redacted!
    let r4 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({ "target": qq_target, "dedupe_key": "redact-p2", "text": "msg4" }),
    )
    .await
    .unwrap();
    let d4_id = r4["delivery"]["delivery_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    {
        let d4 = engine.lock_store().get_delivery(&d4_id).unwrap().unwrap();
        assert_eq!(d4["status"], "failed_before_send", "deterministic notif RPC error must terminate failed_before_send: {d4}");
        assert_eq!(d4["error"]["code"], "qq_config_invalid");
        let msg = d4["error"]["message"].as_str().unwrap_or("");
        assert!(msg.contains("code=-32600"), "expected numeric RPC code: {msg}");
        assert!(!msg.contains(NOTIF_PERM_MARKER), "permanent notif error leaked raw marker: {msg}");
    }

    assert_eq!(
        business_tool_calls.load(Ordering::SeqCst),
        0,
        "business tools/call MUST stay 0 across all init/notification RPC error paths"
    );
    srv.await.expect("mock server task must not panic");
    let _ = fs::remove_dir_all(&root);
}
