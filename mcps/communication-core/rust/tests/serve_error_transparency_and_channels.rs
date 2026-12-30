//! Regression tests for:
//! 1. Cross-machine remote query error allowlist mapping (`map_remote_query_error` & `is_safe_reason_code`):
//!    preserves structured `reason_code`, maps strictly via local Chinese text + cross-machine `next_step`,
//!    and never leaks arbitrary remote free-form error text.
//! 2. QQ channel history & attachment download error classification (NapCat MCP & OneBot direct):
//!    separates gateway offline, target-exists, file-too-large, invalid-ref, and fail-closed
//!    `channel_download_outcome_unknown` (with `details.outcome_unknown = true`, never prompting blind retry).

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use comm_core::serve::config::ServiceConfig;
use comm_core::serve::engine::channels::{handle_download_attachment, handle_read_channel_messages};
use comm_core::serve::engine::errors::{is_safe_reason_code, map_remote_query_error, EngineError};
use comm_core::serve::engine::inbound_relay::ingest_relay_inbound_event;
use comm_core::serve::engine::relay_bridge::{
    decode_remote_rpc_reply, expected_reply_op_for, parse_peer_inbound_policy,
    resolve_pending_rpc_reply, M4RelayBridge, PendingRpcWaiter,
};
use comm_core::serve::engine::status::handle_read_recent_snapshot;
use comm_core::serve::engine::{CoreEngine, RelayBridge};
use comm_core::serve::relay::{
    FallbackRelayTransport, RelayBackend, RelayFuture, RelayInboundEvent, RelayPollKind,
    RelaySendRequest, RelaySendResult,
};
use comm_core::serve::store::{CoreStore, StoreIdentity};
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, oneshot};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

fn temp_dir(prefix: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("comm-core-{prefix}-{}", Uuid::new_v4()));
    fs::create_dir_all(&p).unwrap();
    p
}

async fn read_full_http_request(sock: &mut tokio::net::TcpStream) -> Option<(String, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > 65_536 {
            return None;
        }
    };
    let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let content_len = header_str
        .lines()
        .find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.trim()
                .eq_ignore_ascii_case("content-length")
                .then(|| v.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);
    while buf.len() < header_end + content_len {
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    Some((header_str, buf[header_end..header_end + content_len].to_vec()))
}

#[test]
fn remote_query_error_mapping_uses_local_allowlist_and_blocks_unsafe_codes() {
    assert!(is_safe_reason_code("codex_snapshot_not_allowed"));
    assert!(is_safe_reason_code("antigravity_rpc_failed"));
    assert!(!is_safe_reason_code(""));
    assert!(!is_safe_reason_code("UPPERCASE"));
    assert!(!is_safe_reason_code("bad\ncode"));
    assert!(!is_safe_reason_code("bad:code"));

    let snapshot_reasons = [
        "codex_snapshot_not_allowed",
        "codex_auth_failed",
        "codex_read_busy",
        "codex_read_timeout",
        "codex_proxy_unavailable",
        "codex_visibility_unavailable",
        "codex_upstream_error",
        "antigravity_host_offline",
        "antigravity_conversation_not_found",
        "antigravity_rpc_failed",
        "host_unsupported",
    ];
    for rc in snapshot_reasons {
        let err = map_remote_query_error("host_snapshot_unavailable", Some(rc));
        assert_eq!(err.code, "host_snapshot_unavailable");
        assert_eq!(err.reason_code.as_deref(), Some(rc));
        assert!(err.expose_message, "mapped snapshot reason {rc} should expose local text");
        assert!(err.message.contains("远端"), "snapshot msg should note remote: {}", err.message);
        let next = err.next_step.as_deref().unwrap_or("");
        assert!(!next.is_empty(), "snapshot reason {rc} should provide cross-machine next_step");
    }

    let list_reasons = [
        "codex_list_not_allowed",
        "codex_auth_failed",
        "codex_read_busy",
        "codex_read_timeout",
        "codex_proxy_unavailable",
        "codex_upstream_error",
        "antigravity_host_offline",
        "antigravity_rpc_failed",
        "host_unsupported",
    ];
    for rc in list_reasons {
        let err = map_remote_query_error("host_list_unavailable", Some(rc));
        assert_eq!(err.code, "host_list_unavailable");
        assert_eq!(err.reason_code.as_deref(), Some(rc));
        assert!(err.expose_message, "mapped list reason {rc} should expose local text");
        assert!(err.message.contains("远端"), "list msg should note remote: {}", err.message);
        assert!(err.next_step.is_some());
    }

    // Unknown or injected reason_code under known error code MUST drop the unallowlisted reason_code
    let unknown_reason = map_remote_query_error("host_snapshot_unavailable", Some("unlisted_secret_hint"));
    assert_eq!(unknown_reason.code, "host_snapshot_unavailable");
    assert!(unknown_reason.reason_code.is_none());

    // Unknown error codes (even clean lowercase slugs) MUST collapse to `remote_error` fail-closed
    for raw_code in ["INJECTED\nCODE", "arbitrary_unlisted_slug"] {
        let unknown_code = map_remote_query_error(raw_code, Some("bad"));
        assert_eq!(unknown_code.code, "remote_error");
        assert!(!unknown_code.expose_message);
        assert!(unknown_code.reason_code.is_none());
    }

    // Forbidden with allowlisted denial reason_code preserves safe denial label
    let forb = map_remote_query_error("forbidden", Some("host_snapshot_not_authorized"));
    assert_eq!(forb.code, "forbidden");
    assert_eq!(forb.reason_code.as_deref(), Some("host_snapshot_not_authorized"));
    assert!(forb.expose_message);

    // Allowlisted relay/busy/timeout codes MUST preserve specific Chinese messages (never generic fallback!)
    for (code, expected_substr) in [
        ("relay_transport_busy", "中继通道暂时繁忙"),
        ("relay_route_not_found", "跨机中继路由"),
        ("remote_timeout", "跨机查询超时"),
        ("relay_provider_error", "中继服务返回错误"),
        ("core_busy", "当前繁忙"),
    ] {
        let mapped = map_remote_query_error(code, None);
        assert_eq!(mapped.code, code);
        assert!(
            mapped.message.contains(expected_substr),
            "{code} message should be specific, got: {}",
            mapped.message
        );
    }
}

#[test]
fn missing_codex_desktop_is_explained_locally_for_both_remote_reads() {
    let reason = "codex_native_connection_unavailable";
    for (op, code) in [
        ("snapshot_reply", "host_snapshot_unavailable"),
        ("list_reply", "host_list_unavailable"),
    ] {
        let error = decode_remote_rpc_reply(
            op,
            &json!({"meta":{"ok":false,"error":{
                "code":code,"reason_code":reason,"message":"DO_NOT_ECHO","next_step":"DO_NOT_ECHO"
            }},"body":""}),
        )
        .unwrap_err();
        assert_eq!(error.code, code);
        assert_eq!(error.reason_code.as_deref(), Some(reason));
        assert!(error.expose_message);
        assert!(error.message.contains("远端") && error.message.contains("没有可用的桌面连接"));
        assert!(!error.message.contains("关闭") && !error.message.contains("返回异常"));
        assert!(!error.message.contains("DO_NOT_ECHO"));
        let next = error.next_step.as_deref().unwrap();
        assert!(next.contains("桌面连接") && !next.contains("DO_NOT_ECHO"));
    }
}

#[test]
fn remote_rpc_reply_decoder_handles_legacy_shapes_and_rejects_malformed_or_bare_error() {
    // 1) New peer meta error with safe reason_code maps strictly through local table (ignores raw message)
    let err_new = decode_remote_rpc_reply(
        "snapshot_reply",
        &json!({
            "meta": {
                "ok": false,
                "error": {
                    "code": "host_snapshot_unavailable",
                    "reason_code": "codex_snapshot_not_allowed",
                    "message": "SECRET_REMOTE_RAW_TEXT"
                }
            },
            "body": ""
        }),
    )
    .unwrap_err();
    assert_eq!(err_new.code, "host_snapshot_unavailable");
    assert_eq!(err_new.reason_code.as_deref(), Some("codex_snapshot_not_allowed"));
    assert!(!err_new.message.contains("SECRET_REMOTE_RAW_TEXT"));
    assert!(err_new.expose_message);

    // 2) Legacy peer without reason_code still maps cleanly to safe local message
    let err_legacy = decode_remote_rpc_reply(
        "snapshot_reply",
        &json!({
            "meta": {
                "ok": false,
                "error": {
                    "code": "host_snapshot_unavailable",
                    "message": "OLD_PEER_RAW_TEXT"
                }
            },
            "body": ""
        }),
    )
    .unwrap_err();
    assert_eq!(err_legacy.code, "host_snapshot_unavailable");
    assert!(err_legacy.reason_code.is_none());
    assert!(!err_legacy.message.contains("OLD_PEER_RAW_TEXT"));

    // 3) Bare `error` object without `ok: false` MUST still fail closed (never Ok!)
    let bare_meta_err = decode_remote_rpc_reply(
        "list_reply",
        &json!({
            "meta": {
                "error": { "code": "host_list_unavailable", "reason_code": "antigravity_rpc_failed" }
            },
            "body": "{\"conversations\":[]}"
        }),
    )
    .unwrap_err();
    assert_eq!(bare_meta_err.code, "host_list_unavailable");
    assert_eq!(bare_meta_err.reason_code.as_deref(), Some("antigravity_rpc_failed"));

    let bare_body_err = decode_remote_rpc_reply(
        "snapshot_reply",
        &json!({
            "meta": { "ok": true },
            "body": "{\"error\":{\"code\":\"forbidden\",\"reason_code\":\"host_snapshot_not_authorized\"}}"
        }),
    )
    .unwrap_err();
    assert_eq!(bare_body_err.code, "forbidden");
    assert_eq!(bare_body_err.reason_code.as_deref(), Some("host_snapshot_not_authorized"));

    // 3b) Bare STRING `error` (without `ok: false`) MUST also fail closed as `remote_error`
    let bare_str_err = decode_remote_rpc_reply(
        "list_reply",
        &json!({
            "meta": { "ok": true },
            "body": "{\"error\":\"access denied\"}"
        }),
    )
    .unwrap_err();
    assert_eq!(bare_str_err.code, "remote_error");
    assert!(!bare_str_err.expose_message);

    // 4) Malformed JSON body or completely empty frame MUST fail closed (never fall back to raw frame!)
    let bad_json = decode_remote_rpc_reply(
        "snapshot_reply",
        &json!({ "meta": { "ok": true }, "body": "{not-valid-json" }),
    )
    .unwrap_err();
    assert_eq!(bad_json.code, "remote_error");
    assert!(!bad_json.expose_message);

    let empty_frame = decode_remote_rpc_reply("list_reply", &json!({ "meta": { "ok": true }, "body": "" }))
        .unwrap_err();
    assert_eq!(empty_frame.code, "remote_error");

    // 5) Legacy shapes (`meta.status`, `data`, `meta.reply`, and wrapped `status_reply`) stay supported
    let legacy_meta_status = decode_remote_rpc_reply(
        "status_reply",
        &json!({ "meta": { "ok": true, "status": { "host_online": true } }, "body": "" }),
    )
    .unwrap();
    assert_eq!(legacy_meta_status["host_online"], true);

    let legacy_data = decode_remote_rpc_reply(
        "list_reply",
        &json!({ "meta": { "ok": true }, "data": { "conversations": [] }, "body": "" }),
    )
    .unwrap();
    assert!(legacy_data["conversations"].is_array());

    let wrapped_status = decode_remote_rpc_reply(
        "status_reply",
        &json!({ "meta": { "ok": true }, "body": "{\"ok\":true,\"status\":{\"host_online\":false}}" }),
    )
    .unwrap();
    assert_eq!(wrapped_status["host_online"], false);
}

fn build_channel_engine_for_napcat(base_url: &str) -> (PathBuf, Arc<CoreEngine>) {
    let root = temp_dir("channel-err-napcat");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open_in_memory().unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 2000,
        "adapters": [
            {
                "id": "private-napcat",
                "kind": "napcat_owner",
                "base_url": base_url,
                "route_key": "owner-private",
                "conversation_id": "core-test"
            }
        ],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-channel-err-test-0123456789",
                "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                "allowed_targets": ["owner-private"],
                "allowed_target_scopes": [],
                "origin_kinds": ["agent_message"],
                "allowed_channel_reads": ["owner-private"],
                "allowed_channel_downloads": ["owner-private"]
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
                "adapter_id": "private-napcat",
                "capabilities": { "next_model_boundary": true, "when_idle": false }
            }
        ],
        "channel_windows": [
            {
                "channel": "qq",
                "component": "napcat",
                "window_type": "private",
                "window_id": "owner-private",
                "binding_id": "owner-private"
            }
        ],
        "conversation_routes": []
    }))
    .unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir, None).unwrap();
    assert!(
        engine.napcat_mcp_clients.contains_key("private-napcat"),
        "NapCat MCP fixture must register private-napcat client"
    );
    (root, engine)
}

fn build_channel_engine_for_onebot(base_url: &str) -> (PathBuf, Arc<CoreEngine>) {
    let root = temp_dir("channel-err-onebot");
    let state_dir = root.join("state");
    fs::create_dir_all(&state_dir).unwrap();
    let store = CoreStore::open_in_memory().unwrap();
    let cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 2000,
        "adapters": [
            {
                "id": "direct-onebot",
                "kind": "napcat_owner",
                "base_url": base_url
            }
        ],
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-onebot-err-test-0123456789",
                "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
                "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
                "allowed_targets": ["owner-private"],
                "allowed_target_scopes": [],
                "origin_kinds": ["agent_message"],
                "allowed_channel_reads": ["owner-private"],
                "allowed_channel_downloads": ["owner-private"]
            }
        ],
        "targets": [
            {
                "machine_id": "development",
                "host": "qq",
                "surface": "private",
                "conversation_id": "10001",
                "binding_id": "owner-private",
                "binding_generation": 1,
                "adapter_id": "direct-onebot",
                "capabilities": { "next_model_boundary": true, "when_idle": false }
            }
        ],
        "channel_windows": [
            {
                "channel": "qq",
                "component": "napcat",
                "window_type": "private",
                "window_id": "10001",
                "binding_id": "owner-private"
            }
        ],
        "conversation_routes": []
    }))
    .unwrap();
    let engine = CoreEngine::build(store, cfg, state_dir, None).unwrap();
    assert!(
        engine.onebot_clients.contains_key("direct-onebot"),
        "OneBot fixture must register direct-onebot client"
    );
    (root, engine)
}

#[tokio::test]
async fn napcat_channel_read_and_download_classify_errors_accurately() {
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-2222-3333-4444-555555555555".to_string(),
    };

    // 1) Offline gateway (refused port): MUST report `gateway_unavailable`, NEVER `invalid_attachment_ref`
    let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);
    let (root_off, engine_off) =
        build_channel_engine_for_napcat(&format!("http://127.0.0.1:{closed_port}/napcat/mcp"));
    let principal_off = engine_off.config.principals[0].clone();

    let read_off = handle_read_channel_messages(
        &engine_off,
        &principal_off,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private" }),
    )
    .await
    .unwrap_err();
    assert_eq!(read_off.code, "channel_content_unavailable");
    assert_eq!(read_off.reason_code.as_deref(), Some("gateway_unavailable"));
    assert!(!read_off.message.contains("127.0.0.1"));

    let caller_key = comm_core::serve::store::identity_key(&caller).unwrap();
    engine_off.register_channel_attachment_ref(
        "ncf1:deadbeef".to_string(),
        "owner-private".to_string(),
        "owner-private".to_string(),
        "msg-1".to_string(),
        principal_off.id.clone(),
        caller_key,
    );
    let dl_off = handle_download_attachment(
        &engine_off,
        &principal_off,
        &caller,
        &json!({
            "channel": "qq",
            "window_type": "private",
            "window_id": "owner-private",
            "attachment_ref": "ncf1:deadbeef"
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(dl_off.code, "channel_download_state_unavailable");
    assert_eq!(dl_off.reason_code.as_deref(), Some("gateway_unavailable"));
    let _ = fs::remove_dir_all(&root_off);

    // 2) Live mock NapCat MCP returning distinct structured tool errors & post-send drop
    #[derive(Clone)]
    enum MockReply {
        Json(Value),
        DropSocket,
    }
    let next_tool_reply: Arc<Mutex<MockReply>> = Arc::new(Mutex::new(MockReply::Json(json!({}))));
    let reply_srv = Arc::clone(&next_tool_reply);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let reply_srv = Arc::clone(&reply_srv);
            tokio::spawn(async move {
                let Some((_, body)) = read_full_http_request(&mut sock).await else {
                    return;
                };
                let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let method = req.get("method").and_then(Value::as_str).unwrap_or("");
                match method {
                    "initialize" => {
                        let resp_body = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}"#;
                        let raw = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nmcp-session-id: sid-1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                            resp_body.len()
                        );
                        let _ = sock.write_all(raw.as_bytes()).await;
                    }
                    "notifications/initialized" => {
                        let _ = sock
                            .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                    }
                    "tools/call" => {
                        let action = reply_srv.lock().unwrap().clone();
                        match action {
                            MockReply::DropSocket => {
                                drop(sock);
                            }
                            MockReply::Json(result_obj) => {
                                let resp_body = json!({
                                    "jsonrpc": "2.0",
                                    "id": 2,
                                    "result": result_obj
                                })
                                .to_string();
                                let raw = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                                    resp_body.len()
                                );
                                let _ = sock.write_all(raw.as_bytes()).await;
                            }
                        }
                    }
                    _ => {}
                }
            });
        }
    });

    let (root, engine) =
        build_channel_engine_for_napcat(&format!("http://127.0.0.1:{port}/napcat/mcp"));
    let principal = engine.config.principals[0].clone();

    // 2a) Read returns valid message with attachment_ref (registers ledger)
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "content": [{
            "type": "text",
            "text": json!({
                "messages": [{
                    "messageId": "m-100",
                    "attachments": [{ "attachment_ref": "ncf1:ref100" }]
                }]
            }).to_string()
        }]
    }));
    let read_ok = handle_read_channel_messages(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private" }),
    )
    .await
    .unwrap();
    assert_eq!(read_ok["binding_id"], "owner-private");

    // 2b) HISTORY_CURSOR_UNVERIFIED -> `invalid_cursor`
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "isError": true,
        "content": [{
            "type": "text",
            "text": json!({ "ok": false, "code": "HISTORY_CURSOR_UNVERIFIED", "message": "cursor not verified", "outcomeUnknown": false }).to_string()
        }]
    }));
    let cur_err = handle_read_channel_messages(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private", "cursor": "old-cur" }),
    )
    .await
    .unwrap_err();
    assert_eq!(cur_err.code, "invalid_cursor");

    // 2c) DOWNLOAD_TARGET_EXISTS (also testing soft ok:false without isError:true) -> `invalid_input:download_target_exists`
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "isError": false,
        "content": [{
            "type": "text",
            "text": json!({ "ok": false, "code": "DOWNLOAD_TARGET_EXISTS", "message": "exists", "outcomeUnknown": false }).to_string()
        }]
    }));
    let exists_err = handle_download_attachment(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private", "attachment_ref": "ncf1:ref100" }),
    )
    .await
    .unwrap_err();
    assert_eq!(exists_err.code, "invalid_input");
    assert_eq!(exists_err.reason_code.as_deref(), Some("download_target_exists"));

    // 2d) FILE_TOO_LARGE -> `invalid_input:file_too_large`
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "isError": true,
        "content": [{
            "type": "text",
            "text": json!({ "ok": false, "code": "FILE_TOO_LARGE", "message": "too big", "outcomeUnknown": false }).to_string()
        }]
    }));
    let big_err = handle_download_attachment(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private", "attachment_ref": "ncf1:ref100" }),
    )
    .await
    .unwrap_err();
    assert_eq!(big_err.code, "invalid_input");
    assert_eq!(big_err.reason_code.as_deref(), Some("file_too_large"));

    // 2e) INVALID_ATTACHMENT_REF -> `invalid_attachment_ref`
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "isError": true,
        "content": [{
            "type": "text",
            "text": json!({ "ok": false, "code": "INVALID_ATTACHMENT_REF", "message": "bad ref", "outcomeUnknown": false }).to_string()
        }]
    }));
    let ref_err = handle_download_attachment(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private", "attachment_ref": "ncf1:ref100" }),
    )
    .await
    .unwrap_err();
    assert_eq!(ref_err.code, "invalid_attachment_ref");

    // 2f) FILE_DOWNLOAD_TIMEOUT -> fail-closed `channel_download_outcome_unknown` + `outcome_unknown: true`
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "isError": true,
        "content": [{
            "type": "text",
            "text": json!({ "ok": false, "code": "FILE_DOWNLOAD_TIMEOUT", "message": "timed out", "outcomeUnknown": true }).to_string()
        }]
    }));
    let timeout_err = handle_download_attachment(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private", "attachment_ref": "ncf1:ref100" }),
    )
    .await
    .unwrap_err();
    assert_eq!(timeout_err.code, "channel_download_outcome_unknown");
    assert_eq!(timeout_err.reason_code.as_deref(), Some("upstream_unconfirmed"));
    assert_eq!(
        timeout_err
            .details
            .as_ref()
            .and_then(|d| d.get("outcome_unknown"))
            .and_then(Value::as_bool),
        Some(true)
    );
    assert!(timeout_err.next_step.as_deref().unwrap_or("").contains("勿盲目"));

    // 2g) Bare error object WITHOUT `ok: false` MUST be rejected rather than packed into `messages`!
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "structuredContent": {
            "error": { "code": "UPSTREAM_DENIED", "message": "denied without ok" }
        }
    }));
    let bare_read_err = handle_read_channel_messages(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private" }),
    )
    .await
    .unwrap_err();
    assert_eq!(bare_read_err.code, "channel_content_unavailable");
    assert_eq!(bare_read_err.reason_code.as_deref(), Some("upstream_rejected"));

    // 2g-2) Bare STRING `error` without `ok: false` MUST also be rejected as `upstream_rejected`
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "structuredContent": {
            "error": "access denied",
            "messages": []
        }
    }));
    let bare_str_read_err = handle_read_channel_messages(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private" }),
    )
    .await
    .unwrap_err();
    assert_eq!(bare_str_read_err.code, "channel_content_unavailable");
    assert_eq!(bare_str_read_err.reason_code.as_deref(), Some("upstream_rejected"));

    // 2h) Non-array / missing `messages` payload MUST NOT report read success
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "structuredContent": { "status": "unexpected_shape" }
    }));
    let bad_shape_read = handle_read_channel_messages(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private" }),
    )
    .await
    .unwrap_err();
    assert_eq!(bad_shape_read.code, "channel_content_unavailable");
    assert_eq!(bad_shape_read.reason_code.as_deref(), Some("upstream_unconfirmed"));

    // 2i) `napcat_status` returning `{ ok: true, ready: false, error: {...} }` MUST stay Ok (diagnostic payload!)
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "structuredContent": {
            "ok": true,
            "ready": false,
            "error": { "code": "LOGIN_OFFLINE", "message": "not logged in" }
        }
    }));
    let status_diag = engine
        .napcat_mcp_clients
        .get("private-napcat")
        .unwrap()
        .status()
        .await
        .expect("ok:true diagnostic status payload must not be rejected");
    assert_eq!(status_diag["ok"], true);
    assert_eq!(status_diag["ready"], false);

    // 2j) Download returning malformed receipt without `downloaded: true` MUST fail closed as outcome_unknown
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "structuredContent": { "ok": true, "fileName": "missing-flag.bin" }
    }));
    let bad_dl_receipt = handle_download_attachment(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private", "attachment_ref": "ncf1:ref100" }),
    )
    .await
    .unwrap_err();
    assert_eq!(bad_dl_receipt.code, "channel_download_outcome_unknown");
    assert_eq!(
        bad_dl_receipt
            .details
            .as_ref()
            .and_then(|d| d.get("outcome_unknown"))
            .and_then(Value::as_bool),
        Some(true)
    );

    // 2k) Verified download receipt (`downloaded: true` + `filePath`) succeeds cleanly
    *next_tool_reply.lock().unwrap() = MockReply::Json(json!({
        "structuredContent": {
            "downloaded": true,
            "published": true,
            "outcomeUnknown": false,
            "fileName": "ok.bin",
            "filePath": "C:/temp/ok.bin",
            "fileBytes": 12
        }
    }));
    let dl_ok = handle_download_attachment(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private", "attachment_ref": "ncf1:ref100" }),
    )
    .await
    .unwrap();
    assert_eq!(dl_ok["file"]["downloaded"], true);

    // 2l) Post-send socket drop during download -> MUST also be `channel_download_outcome_unknown`
    *next_tool_reply.lock().unwrap() = MockReply::DropSocket;
    let drop_err = handle_download_attachment(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "owner-private", "attachment_ref": "ncf1:ref100" }),
    )
    .await
    .unwrap_err();
    assert_eq!(drop_err.code, "channel_download_outcome_unknown");
    assert_eq!(
        drop_err
            .details
            .as_ref()
            .and_then(|d| d.get("outcome_unknown"))
            .and_then(Value::as_bool),
        Some(true)
    );

    srv.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn onebot_direct_channel_errors_separate_offline_rejection_and_unknown() {
    let caller = StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "11111111-2222-3333-4444-555555555555".to_string(),
    };

    // 1) Offline OneBot -> `gateway_unavailable`
    let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_port = closed.local_addr().unwrap().port();
    drop(closed);
    let (root_off, engine_off) =
        build_channel_engine_for_onebot(&format!("http://127.0.0.1:{closed_port}"));
    let p_off = engine_off.config.principals[0].clone();
    let dl_off = handle_download_attachment(
        &engine_off,
        &p_off,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "10001", "attachment_ref": "f-1" }),
    )
    .await
    .unwrap_err();
    assert_eq!(dl_off.code, "channel_download_state_unavailable");
    assert_eq!(dl_off.reason_code.as_deref(), Some("gateway_unavailable"));
    let _ = fs::remove_dir_all(&root_off);

    // 2) Live OneBot returning API error vs abrupt drop
    let mode = Arc::new(Mutex::new(0u8));
    let mode_srv = Arc::clone(&mode);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let mode_srv = Arc::clone(&mode_srv);
            tokio::spawn(async move {
                let Some(_) = read_full_http_request(&mut sock).await else {
                    return;
                };
                let m = *mode_srv.lock().unwrap();
                if m == 0 {
                    let body = r#"{"status":"failed","retcode":1200,"message":"file expired"}"#;
                    let raw = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(raw.as_bytes()).await;
                } else if m == 2 {
                    let body = r#"{"status":"ok","retcode":0,"data":{}}"#;
                    let raw = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(raw.as_bytes()).await;
                } else {
                    drop(sock);
                }
            });
        }
    });

    let (root, engine) = build_channel_engine_for_onebot(&format!("http://127.0.0.1:{port}"));
    let principal = engine.config.principals[0].clone();

    // Direct OneBot MUST reject non-empty cursor rather than silently returning page 1
    let cur_err = handle_read_channel_messages(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "10001", "cursor": "page-2" }),
    )
    .await
    .unwrap_err();
    assert_eq!(cur_err.code, "invalid_cursor");

    // Empty `{}` data from OneBot get_friend_msg_history / get_file MUST fail closed (never fake success!)
    *mode.lock().unwrap() = 2;
    let empty_read = handle_read_channel_messages(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "10001" }),
    )
    .await
    .unwrap_err();
    assert_eq!(empty_read.code, "channel_content_unavailable");
    assert_eq!(empty_read.reason_code.as_deref(), Some("upstream_unconfirmed"));

    let empty_dl = handle_download_attachment(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "10001", "attachment_ref": "f-1" }),
    )
    .await
    .unwrap_err();
    assert_eq!(empty_dl.code, "channel_download_outcome_unknown");
    assert_eq!(
        empty_dl
            .details
            .as_ref()
            .and_then(|d| d.get("outcome_unknown"))
            .and_then(Value::as_bool),
        Some(true)
    );

    *mode.lock().unwrap() = 0;
    let api_err = handle_download_attachment(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "10001", "attachment_ref": "f-1" }),
    )
    .await
    .unwrap_err();
    assert_eq!(api_err.code, "channel_download_state_unavailable");
    assert_eq!(api_err.reason_code.as_deref(), Some("upstream_rejected"));

    *mode.lock().unwrap() = 1;
    let drop_err = handle_download_attachment(
        &engine,
        &principal,
        &caller,
        &json!({ "channel": "qq", "window_type": "private", "window_id": "10001", "attachment_ref": "f-1" }),
    )
    .await
    .unwrap_err();
    assert_eq!(drop_err.code, "channel_download_outcome_unknown");
    assert_eq!(
        drop_err
            .details
            .as_ref()
            .and_then(|d| d.get("outcome_unknown"))
            .and_then(Value::as_bool),
        Some(true)
    );

    srv.abort();
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn pending_rpc_reply_matching_enforces_expected_machine_and_op() {
    assert_eq!(expected_reply_op_for("status_query"), Some("status_reply"));
    assert_eq!(expected_reply_op_for("list_query"), Some("list_reply"));
    assert_eq!(expected_reply_op_for("snapshot_query"), Some("snapshot_reply"));
    assert_eq!(expected_reply_op_for("unknown_query"), None);

    let pending: Mutex<HashMap<String, PendingRpcWaiter>> = Mutex::new(HashMap::new());
    let (tx, mut rx) = oneshot::channel();
    pending.lock().unwrap().insert(
        "rpc-snap-1".to_string(),
        PendingRpcWaiter {
            expected_machine: "development".to_string(),
            expected_reply_op: "snapshot_reply",
            tx,
        },
    );

    // 1) Wrong peer machine MUST NOT consume or remove the pending waiter
    let wrong_machine = resolve_pending_rpc_reply(
        &pending,
        "rpc-snap-1",
        "rogue-machine",
        "snapshot_reply",
        &json!({ "meta": { "ok": true }, "body": "{\"turns\":[]}" }),
    );
    assert!(!wrong_machine);
    assert!(pending.lock().unwrap().contains_key("rpc-snap-1"));
    assert!(rx.try_recv().is_err());

    // 2) Right machine but wrong op (`status_reply` for a `snapshot_query`) MUST NOT consume waiter
    let wrong_op = resolve_pending_rpc_reply(
        &pending,
        "rpc-snap-1",
        "development",
        "status_reply",
        &json!({ "meta": { "ok": true }, "body": "{\"ok\":true,\"status\":{\"host_online\":true}}" }),
    );
    assert!(!wrong_op);
    assert!(pending.lock().unwrap().contains_key("rpc-snap-1"));
    assert!(rx.try_recv().is_err());

    // 3) Matching (expected_machine, expected_reply_op) consumes waiter and delivers decoded reply
    let matched = resolve_pending_rpc_reply(
        &pending,
        "rpc-snap-1",
        "development",
        "snapshot_reply",
        &json!({
            "meta": { "ok": true },
            "body": "{\"thread_id\":\"t-1\",\"turns\":[{\"turn_id\":\"1\",\"messages\":[]}]}"
        }),
    );
    assert!(matched);
    assert!(!pending.lock().unwrap().contains_key("rpc-snap-1"));
    let reply = rx.try_recv().unwrap().unwrap();
    assert_eq!(reply["thread_id"], "t-1");
}

#[tokio::test]
async fn remote_snapshot_real_sender_receiver_enforces_explicit_policy_and_rpc_match_before_proxy() {
    let allowed_caller_cid = "11111111-1111-4111-8111-111111111111";
    let allowed_target_cid = "22222222-2222-4222-8222-222222222222";
    let wrong_caller_cid = "33333333-3333-4333-8333-333333333333";
    let wrong_target_cid = "44444444-4444-4444-8444-444444444444";

    // 1) Local mock Codex :18631 proxy with atomic hit counter and header capture
    let proxy_hits = Arc::new(AtomicUsize::new(0));
    let seen_view_headers: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let hits_srv = Arc::clone(&proxy_hits);
    let headers_srv = Arc::clone(&seen_view_headers);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port = listener.local_addr().unwrap().port();
    let proxy_srv = tokio::spawn(async move {
        while let Ok((mut sock, _)) = listener.accept().await {
            let hits_srv = Arc::clone(&hits_srv);
            let headers_srv = Arc::clone(&headers_srv);
            tokio::spawn(async move {
                let Some((headers, body)) = read_full_http_request(&mut sock).await else {
                    return;
                };
                hits_srv.fetch_add(1, Ordering::SeqCst);
                for line in headers.lines() {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("x-codex-snapshot-view") {
                            headers_srv.lock().unwrap().push(v.trim().to_string());
                        }
                    }
                }
                let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let tid = req
                    .get("thread_id")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let resp_body = json!({
                    "thread_id": tid,
                    "turns": [{
                        "turn_id": "turn-real-1",
                        "status": "completed",
                        "body_visibility": "native_summary",
                        "messages": [
                            { "role": "user", "text": "cross-machine prompt" },
                            { "role": "assistant", "text": "cross-machine visible summary" }
                        ]
                    }],
                    "coverage": {
                        "partial": true,
                        "reasons": ["native_display_summary"]
                    }
                })
                .to_string();
                let raw = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = sock.write_all(raw.as_bytes()).await;
            });
        }
    });

    // 2) Receiver engine (`development`) with real codex_proxy adapter + explicit `snapshot_permissions`
    let recv_root = temp_dir("remote-snap-recv");
    let recv_state = recv_root.join("state");
    fs::create_dir_all(&recv_state).unwrap();
    let conn_file = recv_root.join("codex-connection.json");
    fs::write(
        &conn_file,
        json!({
            "base_url": format!("http://127.0.0.1:{proxy_port}"),
            "token": "tok-codex-write-0123456789",
            "content_read_token": "tok-codex-read-0123456789"
        })
        .to_string(),
    )
    .unwrap();
    let recv_store = CoreStore::open_in_memory().unwrap();
    let recv_cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "development",
        "delivery_timeout_ms": 4000,
        "adapters": [{
            "id": "codex-local",
            "kind": "codex_proxy",
            "connection_file": conn_file.to_string_lossy()
        }],
        "principals": [{
            "id": "local-ag",
            "token": "tok-recv-local-0123456789",
            "identity": { "machine_id": "development", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
            "caller_scope": { "machine_id": "development", "host": "antigravity", "surface": "desktop" },
            "allowed_targets": [],
            "allowed_target_scopes": [],
            "origin_kinds": ["agent_message"]
        }],
        "targets": [],
        "conversation_routes": [{
            "machine_id": "development",
            "host": "codex",
            "surface": "desktop",
            "adapter_id": "codex-local",
            "capabilities": { "next_model_boundary": true, "when_idle": true }
        }]
    }))
    .unwrap();
    let recv_engine = CoreEngine::build(recv_store, recv_cfg, recv_state, None).unwrap();
    assert!(
        recv_engine.get_codex_client("codex-local").is_some(),
        "receiver fixture must register codex-local client"
    );

    // Explicit `snapshot_permissions`: even though `inbound_scopes` allows `codex/desktop`,
    // ONLY the explicit (allowed_caller_cid -> allowed_target_cid) pair may read snapshots!
    let explicit_policy = parse_peer_inbound_policy(
        &json!({
            "inbound_scopes": [
                { "machine_id": "development", "host": "codex", "surface": "desktop" }
            ],
            "snapshot_permissions": [{
                "caller": {
                    "machine_id": "training",
                    "host": "antigravity",
                    "surface": "desktop",
                    "conversation_id": allowed_caller_cid
                },
                "target": {
                    "machine_id": "development",
                    "host": "codex",
                    "surface": "desktop",
                    "conversation_id": allowed_target_cid
                }
            }]
        }),
        "development",
        "training",
    );
    recv_engine.set_relay_peer_policies(HashMap::from([("training".to_string(), explicit_policy)]));

    struct CaptureBridge {
        sent: Arc<Mutex<Vec<RelaySendRequest>>>,
    }
    impl RelayBridge for CaptureBridge {
        fn send_frame(
            &self,
            request: RelaySendRequest,
        ) -> BoxFuture<'static, Result<RelaySendResult, EngineError>> {
            let sent = Arc::clone(&self.sent);
            Box::pin(async move {
                sent.lock().unwrap().push(request);
                Ok(RelaySendResult {
                    relay_id: "recv-reply-1".into(),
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
            Box::pin(async { Err(EngineError::new("unsupported_op", "stub")) })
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
            Box::pin(async { Err(EngineError::new("unsupported_op", "stub")) })
        }
        fn query_remote_snapshot(
            &self,
            _: &str,
            _: &StoreIdentity,
            _: &StoreIdentity,
            _: usize,
        ) -> BoxFuture<'static, Result<Value, EngineError>> {
            Box::pin(async { Err(EngineError::new("unsupported_op", "stub")) })
        }
    }

    let recv_captured: Arc<Mutex<Vec<RelaySendRequest>>> = Arc::new(Mutex::new(Vec::new()));
    recv_engine.attach_relay_bridge(Arc::new(CaptureBridge {
        sent: Arc::clone(&recv_captured),
    }));

    // 3) Sender engine (`training`) using REAL `M4RelayBridge` + `FallbackRelayTransport` + `spawn_workers`
    let send_root = temp_dir("remote-snap-send");
    let send_state = send_root.join("state");
    fs::create_dir_all(&send_state).unwrap();
    let send_store = CoreStore::open_in_memory().unwrap();
    let send_cfg: ServiceConfig = serde_json::from_value(json!({
        "local_machine_id": "training",
        "delivery_timeout_ms": 4000,
        "adapters": [],
        "principals": [{
            "id": "training-ag",
            "token": "tok-send-local-0123456789",
            "identity": { "machine_id": "training", "host": "antigravity", "surface": "desktop", "conversation_id": "*" },
            "caller_scope": { "machine_id": "training", "host": "antigravity", "surface": "desktop" },
            "allowed_targets": [],
            "allowed_target_scopes": [
                { "machine_id": "development", "host": "codex", "surface": "desktop" }
            ],
            "allowed_host_snapshots": [
                { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": "*" }
            ],
            "origin_kinds": ["agent_message"]
        }],
        "targets": [],
        "conversation_routes": []
    }))
    .unwrap();
    let send_engine = CoreEngine::build(send_store, send_cfg, send_state, None).unwrap();

    struct LoopbackRelayBackend {
        recv_engine: Arc<CoreEngine>,
        recv_captured: Arc<Mutex<Vec<RelaySendRequest>>>,
        outbound_recorded: Arc<Mutex<Vec<RelaySendRequest>>>,
        inbound_tx: broadcast::Sender<RelayInboundEvent>,
    }
    impl RelayBackend for LoopbackRelayBackend {
        fn healthy(&self) -> bool {
            true
        }
        fn send<'a>(
            &'a self,
            request: &'a RelaySendRequest,
            _cancel: &'a CancellationToken,
        ) -> RelayFuture<'a, RelaySendResult> {
            let req = request.clone();
            self.outbound_recorded.lock().unwrap().push(req.clone());
            let recv_engine = Arc::clone(&self.recv_engine);
            let recv_captured = Arc::clone(&self.recv_captured);
            let inbound_tx = self.inbound_tx.clone();
            tokio::spawn(async move {
                let req_id = req
                    .meta
                    .get("request_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let inbound_ev = RelayInboundEvent {
                    relay_id: format!("wire-{}", Uuid::new_v4()),
                    from_machine: "training".to_string(),
                    op: req.op.clone(),
                    seq: 1,
                    frame: json!({
                        "source": req.source,
                        "meta": req.meta,
                        "body": req.body,
                    }),
                    attachments: vec![],
                    received_at: chrono::Utc::now().to_rfc3339(),
                    transport_mode: "cloud".to_string(),
                };
                assert!(ingest_relay_inbound_event(&recv_engine, inbound_ev).await);
                let reply = recv_captured
                    .lock()
                    .unwrap()
                    .pop()
                    .expect("receiver must emit snapshot_reply");

                // First inject a spoofed reply from a WRONG machine with the SAME request_id
                let _ = inbound_tx.send(RelayInboundEvent {
                    relay_id: "spoof-wrong-machine".into(),
                    from_machine: "rogue-machine".into(),
                    op: "snapshot_reply".into(),
                    seq: 2,
                    frame: json!({
                        "source": "core/system/rogue-machine",
                        "meta": { "in_reply_to_request_id": req_id, "ok": true },
                        "body": "{\"thread_id\":\"poisoned\",\"turns\":[]}"
                    }),
                    attachments: vec![],
                    received_at: chrono::Utc::now().to_rfc3339(),
                    transport_mode: "cloud".into(),
                });
                // Second inject a mismatched-op (`status_reply`) from the RIGHT machine with the SAME request_id
                let _ = inbound_tx.send(RelayInboundEvent {
                    relay_id: "spoof-wrong-op".into(),
                    from_machine: "development".into(),
                    op: "status_reply".into(),
                    seq: 3,
                    frame: json!({
                        "source": "core/system/development",
                        "meta": { "in_reply_to_request_id": req_id, "ok": true },
                        "body": "{\"ok\":true,\"status\":{\"host_online\":true}}"
                    }),
                    attachments: vec![],
                    received_at: chrono::Utc::now().to_rfc3339(),
                    transport_mode: "cloud".into(),
                });
                // Finally deliver the authentic `snapshot_reply` from `development`
                let _ = inbound_tx.send(RelayInboundEvent {
                    relay_id: "real-snap-reply".into(),
                    from_machine: "development".into(),
                    op: reply.op,
                    seq: 4,
                    frame: json!({
                        "source": reply.source,
                        "meta": reply.meta,
                        "body": reply.body,
                    }),
                    attachments: vec![],
                    received_at: chrono::Utc::now().to_rfc3339(),
                    transport_mode: "cloud".into(),
                });
            });
            Box::pin(async {
                Ok(RelaySendResult {
                    relay_id: "send-ok-1".into(),
                    transport_mode: "cloud".into(),
                    node_id: None,
                    bundle_id: None,
                })
            })
        }
        fn poll<'a>(
            &'a self,
            _kind: RelayPollKind,
            _cancel: &'a CancellationToken,
        ) -> RelayFuture<'a, Vec<RelayInboundEvent>> {
            Box::pin(async { Ok(Vec::new()) })
        }
        fn subscribe(&self) -> Option<broadcast::Receiver<RelayInboundEvent>> {
            Some(self.inbound_tx.subscribe())
        }
        fn acknowledge<'a>(&'a self, _event: &'a RelayInboundEvent) -> RelayFuture<'a, ()> {
            Box::pin(async { Ok(()) })
        }
        fn diagnostics(&self) -> Value {
            json!({ "kind": "loopback_test" })
        }
        fn close<'a>(&'a self) -> RelayFuture<'a, ()> {
            Box::pin(async { Ok(()) })
        }
    }

    let (inbound_tx, _keep_rx) = broadcast::channel(16);
    let outbound_recorded: Arc<Mutex<Vec<RelaySendRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let transport = Arc::new(FallbackRelayTransport::new(
        Arc::new(LoopbackRelayBackend {
            recv_engine: Arc::clone(&recv_engine),
            recv_captured: Arc::clone(&recv_captured),
            outbound_recorded: Arc::clone(&outbound_recorded),
            inbound_tx,
        }),
        None,
    ));
    let send_bridge = M4RelayBridge::new(
        transport,
        "training".to_string(),
        vec!["development".to_string()],
        send_engine.shutdown.clone(),
    );
    let send_workers = send_bridge.spawn_workers(Arc::clone(&send_engine));
    send_engine.attach_relay_bridge(send_bridge);
    tokio::time::sleep(Duration::from_millis(30)).await;

    // Case 1 (ALLOW): real sender -> real M4RelayBridge -> real receiver -> explicit policy -> mock :18631
    let send_principal = send_engine.config.principals[0].clone();
    let allowed_caller = StoreIdentity {
        machine_id: "training".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: allowed_caller_cid.to_string(),
    };
    let snap_ok = handle_read_recent_snapshot(
        &send_engine,
        &send_principal,
        &allowed_caller,
        &json!({
            "target": {
                "machine_id": "development",
                "host": "codex",
                "surface": "desktop",
                "conversation_id": allowed_target_cid
            },
            "last_rounds": 3
        }),
    )
    .await
    .expect("authorized real sender->receiver snapshot should succeed even after spoofed replies");
    assert_eq!(snap_ok["thread_id"], allowed_target_cid);
    assert_eq!(
        snap_ok["turns"][0]["messages"][1]["text"],
        "cross-machine visible summary"
    );
    assert_eq!(
        proxy_hits.load(Ordering::SeqCst),
        1,
        "authorized snapshot should hit local mock proxy exactly once"
    );
    assert_eq!(
        seen_view_headers.lock().unwrap().as_slice(),
        &["native_summary".to_string()],
        "explicit snapshot MUST send X-Codex-Snapshot-View: native_summary"
    );
    {
        let out = outbound_recorded.lock().unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].op, "snapshot_query");
        assert_eq!(
            out[0].source,
            format!("antigravity/desktop/{allowed_caller_cid}")
        );
        assert_eq!(out[0].meta["caller"]["machine_id"], "training");
        assert_eq!(out[0].meta["target"]["conversation_id"], allowed_target_cid);
    }

    // 4) All denial cases MUST fail closed BEFORE touching local Codex proxy (proxy_hits stays 0!)
    proxy_hits.store(0, Ordering::SeqCst);
    let deny_cases: Vec<(&str, &str, Value)> = vec![
        (
            "unauthorized_catlink_principal",
            "training",
            json!({
                "source": "catlink/bridge/owner-catlink",
                "meta": {
                    "request_id": "deny-catlink",
                    "caller": { "machine_id": "training", "host": "catlink", "surface": "bridge", "conversation_id": "owner-catlink" },
                    "target": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "same_machine_wrong_caller_conversation",
            "training",
            json!({
                "source": format!("antigravity/desktop/{wrong_caller_cid}"),
                "meta": {
                    "request_id": "deny-wrong-caller",
                    "caller": { "machine_id": "training", "host": "antigravity", "surface": "desktop", "conversation_id": wrong_caller_cid },
                    "target": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "contradictory_source_vs_meta_caller_host",
            "training",
            json!({
                "source": format!("antigravity/desktop/{allowed_caller_cid}"),
                "meta": {
                    "request_id": "deny-host-mismatch",
                    "caller": { "machine_id": "training", "host": "codex", "surface": "desktop", "conversation_id": allowed_caller_cid },
                    "target": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "contradictory_source_vs_meta_caller_cid",
            "training",
            json!({
                "source": format!("antigravity/desktop/{wrong_caller_cid}"),
                "meta": {
                    "request_id": "deny-cid-mismatch",
                    "caller": { "machine_id": "training", "host": "antigravity", "surface": "desktop", "conversation_id": allowed_caller_cid },
                    "target": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "contradictory_meta_caller_machine_id",
            "training",
            json!({
                "source": format!("antigravity/desktop/{allowed_caller_cid}"),
                "meta": {
                    "request_id": "deny-machine-mismatch",
                    "caller": { "machine_id": "other-machine", "host": "antigravity", "surface": "desktop", "conversation_id": allowed_caller_cid },
                    "target": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "missing_meta_caller_host_must_not_default_to_antigravity",
            "training",
            json!({
                "source": format!("antigravity/desktop/{allowed_caller_cid}"),
                "meta": {
                    "request_id": "deny-missing-host",
                    "caller": { "machine_id": "training", "surface": "desktop", "conversation_id": allowed_caller_cid },
                    "target": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "missing_meta_caller_object",
            "training",
            json!({
                "source": format!("antigravity/desktop/{allowed_caller_cid}"),
                "meta": {
                    "request_id": "deny-no-caller",
                    "target": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "system_routing_source_spoof",
            "training",
            json!({
                "source": "core/system/training",
                "meta": {
                    "request_id": "deny-sys-source",
                    "caller": { "machine_id": "training", "host": "core", "surface": "system", "conversation_id": "training" },
                    "target": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "unauthorized_local_target_conversation",
            "training",
            json!({
                "source": format!("antigravity/desktop/{allowed_caller_cid}"),
                "meta": {
                    "request_id": "deny-wrong-target",
                    "caller": { "machine_id": "training", "host": "antigravity", "surface": "desktop", "conversation_id": allowed_caller_cid },
                    "target": { "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": wrong_target_cid }
                }
            }),
        ),
        (
            "non_local_target_machine_hop",
            "training",
            json!({
                "source": format!("antigravity/desktop/{allowed_caller_cid}"),
                "meta": {
                    "request_id": "deny-hop-machine",
                    "caller": { "machine_id": "training", "host": "antigravity", "surface": "desktop", "conversation_id": allowed_caller_cid },
                    "target": { "machine_id": "third-machine", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "target_contact_alias_indirection",
            "training",
            json!({
                "source": format!("antigravity/desktop/{allowed_caller_cid}"),
                "meta": {
                    "request_id": "deny-contact-alias",
                    "caller": { "machine_id": "training", "host": "antigravity", "surface": "desktop", "conversation_id": allowed_caller_cid },
                    "target": { "contact": "sample-codex", "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "target_binding_id_indirection",
            "training",
            json!({
                "source": format!("antigravity/desktop/{allowed_caller_cid}"),
                "meta": {
                    "request_id": "deny-binding-id",
                    "caller": { "machine_id": "training", "host": "antigravity", "surface": "desktop", "conversation_id": allowed_caller_cid },
                    "target": { "binding_id": "static-binding-1", "machine_id": "development", "host": "codex", "surface": "desktop", "conversation_id": allowed_target_cid }
                }
            }),
        ),
        (
            "target_missing_surface_not_concrete_4_field",
            "training",
            json!({
                "source": format!("antigravity/desktop/{allowed_caller_cid}"),
                "meta": {
                    "request_id": "deny-incomplete-target",
                    "caller": { "machine_id": "training", "host": "antigravity", "surface": "desktop", "conversation_id": allowed_caller_cid },
                    "target": { "machine_id": "development", "host": "codex", "conversation_id": allowed_target_cid }
                }
            }),
        ),
    ];

    for (label, from_machine, frame) in deny_cases {
        recv_captured.lock().unwrap().clear();
        let ev = RelayInboundEvent {
            relay_id: format!("deny-{label}"),
            from_machine: from_machine.to_string(),
            op: "snapshot_query".to_string(),
            seq: 10,
            frame,
            attachments: vec![],
            received_at: chrono::Utc::now().to_rfc3339(),
            transport_mode: "cloud".to_string(),
        };
        assert!(ingest_relay_inbound_event(&recv_engine, ev).await, "{label}");
        let replies = recv_captured.lock().unwrap();
        assert_eq!(replies.len(), 1, "{label}: receiver must emit single reply");
        assert_eq!(replies[0].op, "snapshot_reply", "{label}");
        assert_eq!(replies[0].meta["ok"], false, "{label}");
        assert_eq!(
            replies[0].meta.pointer("/error/code").and_then(Value::as_str),
            Some("forbidden"),
            "{label}: must fail closed with forbidden"
        );
        assert_eq!(
            replies[0]
                .meta
                .pointer("/error/reason_code")
                .and_then(Value::as_str),
            Some("host_snapshot_not_authorized"),
            "{label}: must emit safe host_snapshot_not_authorized reason_code"
        );
    }
    assert_eq!(
        proxy_hits.load(Ordering::SeqCst),
        0,
        "NONE of the 13 denied/malformed/spoofed requests may ever reach local Codex proxy"
    );

    send_engine.shutdown.cancel();
    recv_engine.shutdown.cancel();
    for h in send_workers {
        h.abort();
    }
    proxy_srv.abort();
    let _ = fs::remove_dir_all(&send_root);
    let _ = fs::remove_dir_all(&recv_root);
}
