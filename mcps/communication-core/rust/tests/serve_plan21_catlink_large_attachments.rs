//! Plan 21: CatLink large outbound attachments (up to 32 files, 4 GiB/file, 8 GiB/message across
//! both normal and `cleanup_after_accepted=true` sends), synchronous preflight at `send_message`
//! entry (including QQ `in_reply_to` 4-file/50 MiB fallback parity), streaming 64 KiB SHA-256 off
//! the Tokio runtime, `cleanup_after_accepted` top-level passthrough, 300s outer delivery timeout
//! budget, cooperative cancel/deadline request guard, and `403`/`413`/`507` `BridgeRejected`
//! sanitized detail propagation.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use uuid::Uuid;

use comm_core::serve::config::ServiceConfig;
use comm_core::serve::engine::attachment_cleanup::{
    capture_cleanup_spec_with_budget, normalize_path_key,
};
use comm_core::serve::engine::messaging::{
    delivery_hard_timeout, dispatch_pending_once, handle_get_message, handle_send_message,
    handle_send_message_with_cancel,
};
use comm_core::serve::engine::CoreEngine;
use comm_core::serve::store::{CoreStore, StoreIdentity};
use tokio_util::sync::CancellationToken;

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "comm-core-plan21-{label}-{}-{}",
        std::process::id(),
        Uuid::new_v4()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn build_test_engine(state_dir: PathBuf, catlink_base_url: &str) -> Arc<CoreEngine> {
    fs::create_dir_all(&state_dir).unwrap();
    let cfg_val = json!({
        "local_machine_id": "development",
        "multi_recipient_enabled": true,
        "principals": [
            {
                "id": "authorized-antigravity-host",
                "token": "tok-plan21-ag-host-valid-token-32chars",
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
                "origin_kinds": ["agent_message"],
                "allowed_targets": ["owner-private-chat"],
                "allowed_target_scopes": [
                    { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
                ]
            },
            {
                "id": "authorized-qq-inbound",
                "token": "tok-plan21-qq-inbound-valid-token-32c",
                "identity": {
                    "machine_id": "development",
                    "host": "qq",
                    "surface": "private",
                    "conversation_id": "owner-private"
                },
                "origin_kinds": ["human_message"],
                "allowed_targets": ["*"],
                "allowed_target_scopes": [
                    { "machine_id": "development", "host": "antigravity", "surface": "desktop" }
                ]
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
        "adapters": [
            {
                "id": "napcat-owner-private",
                "kind": "napcat_owner",
                "base_url": "http://127.0.0.1:1/napcat/mcp",
                "route_key": "owner-private",
                "allowed_attachment_roots": []
            }
        ],
        "targets": [
            {
                "binding_id": "owner-private-chat",
                "binding_generation": 1,
                "machine_id": "development",
                "host": "qq",
                "surface": "private",
                "conversation_id": "owner-private",
                "adapter_id": "napcat-owner-private",
                "capabilities": { "next_model_boundary": true, "when_idle": false },
                "evidence": "plan21_test"
            }
        ],
        "catlink_outbound": {
            "base_url": catlink_base_url,
            "bearer_token": "tok-plan21-catlink-valid-bearer-token-32c",
            "timeout_ms": 5000,
            "routes": [{ "binding_id": "owner-private-chat", "mode": "catlink_primary" }],
            "allowed_attachment_roots": []
        }
    });
    let cfg: ServiceConfig = serde_json::from_value(cfg_val).expect("valid ServiceConfig");
    let store = CoreStore::open(&state_dir.join("core.sqlite")).unwrap();
    CoreEngine::build(store, cfg, state_dir, None).expect("CoreEngine build")
}

fn caller_ag() -> StoreIdentity {
    StoreIdentity {
        machine_id: "development".to_string(),
        host: "antigravity".to_string(),
        surface: "desktop".to_string(),
        conversation_id: "plan21-ag-conv".to_string(),
    }
}

async fn read_http_json_body(sock: &mut tokio::net::TcpStream) -> Value {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = sock.read(&mut tmp).await.unwrap_or(0);
        assert!(n > 0, "unexpected EOF before headers");
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let headers = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let content_len = headers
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
        let n = sock.read(&mut tmp).await.unwrap_or(0);
        assert!(n > 0, "unexpected EOF before body");
        buf.extend_from_slice(&tmp[..n]);
    }
    serde_json::from_slice(&buf[header_end..header_end + content_len]).unwrap()
}

fn count_messages(state_dir: &PathBuf) -> i64 {
    let conn = rusqlite::Connection::open(state_dir.join("core.sqlite")).unwrap();
    conn.query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))
        .unwrap()
}

#[tokio::test]
async fn catlink_delivers_six_attachments_and_66mib_streaming_with_cleanup_passthrough() {
    let dir = make_temp_dir("multi-and-66mib");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let captured: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let cap_srv = Arc::clone(&captured);

    let srv = tokio::spawn(async move {
        for idx in 0..2 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let payload = read_http_json_body(&mut sock).await;
            let mid = payload["message_id"].as_str().unwrap().to_string();
            let did = payload["delivery_id"].as_str().unwrap().to_string();
            cap_srv.lock().await.push(payload);
            let body = json!({
                "status": "accepted",
                "message_id": mid,
                "delivery_id": did,
                "receipt_id": format!("rcpt-plan21-{idx}"),
                "persisted_at": "2026-12-29T00:10:00.000Z"
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let state_dir = dir.join("state");
    let engine = build_test_engine(state_dir, &format!("http://127.0.0.1:{port}"));
    let principal = engine.config.principals[0].clone();
    let caller = caller_ag();

    // 1) 6 attachments (exceeds legacy 4-file limit), cleanup_after_accepted=false
    let mut six_paths = Vec::new();
    for i in 0..6 {
        let p = dir.join(format!("bundle_{i}.bin"));
        fs::write(&p, format!("six-pack-payload-{i}")).unwrap();
        six_paths.push(p.to_string_lossy().into_owned());
    }
    let send_six = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "dedupe_key": "plan21-six-pack",
            "text": "6 件大礼包测试",
            "attachment_refs": six_paths,
        }),
    )
    .await
    .expect("6 attachments to catlink must succeed at entry");
    let mid_six = send_six["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;

    let got_six = handle_get_message(&engine, &caller, &json!({ "message_id": mid_six }))
        .await
        .unwrap();
    assert_eq!(got_six["delivery"]["status"], json!("accepted"));

    // 2) Single 66 MiB file (exceeds both legacy 50 MiB core cap and legacy 64 MiB bridge cap)
    //    with cleanup_after_accepted=true
    let big_path = dir.join("video_66mib.mp4");
    let big_size: u64 = 66 * 1024 * 1024;
    let mut expected_hasher = Sha256::new();
    {
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&big_path)
            .unwrap();
        let block = vec![0x5Au8; 1024 * 1024];
        for _ in 0..66 {
            f.write_all(&block).unwrap();
            expected_hasher.update(&block);
        }
        f.flush().unwrap();
    }
    let expected_sha = hex::encode(expected_hasher.finalize());

    let send_big = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "dedupe_key": "plan21-66mib-cleanup",
            "text": "66 MiB 大视频流式哈希与发后即删测试",
            "attachment_refs": [big_path.to_string_lossy()],
            "cleanup_after_accepted": true,
        }),
    )
    .await
    .expect("66 MiB attachment to catlink must pass preflight & cleanup capture");
    let mid_big = send_big["message"]["message_id"].as_str().unwrap().to_string();

    // Verify outer hard delivery timeout gives 300s (> 110s hash preprocess + 180s POST) for CatLink attachments vs 75s for text.
    let (msg_big_rec, del_big_rec) = {
        let store = engine.lock_store();
        (
            store.get_message(&mid_big).unwrap().unwrap(),
            store.get_delivery_for_message(&mid_big).unwrap().unwrap(),
        )
    };
    assert_eq!(
        delivery_hard_timeout(&engine, &msg_big_rec, &del_big_rec),
        Some(Duration::from_secs(300))
    );
    let mut text_only_msg = msg_big_rec.clone();
    text_only_msg["envelope"]["attachment_refs"] = json!([]);
    assert_eq!(
        delivery_hard_timeout(&engine, &text_only_msg, &del_big_rec),
        Some(Duration::from_secs(75))
    );

    dispatch_pending_once(&engine).await;
    srv.await.expect("mock bridge finished");

    for _ in 0..80 {
        if !big_path.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        !big_path.exists(),
        "66 MiB file with cleanup_after_accepted=true must be cleaned after accepted"
    );

    let payloads = captured.lock().await;
    assert_eq!(payloads.len(), 2);
    assert_eq!(payloads[0]["cleanup_after_accepted"], json!(false));
    assert_eq!(payloads[0]["attachments"].as_array().unwrap().len(), 6);
    assert_eq!(payloads[1]["cleanup_after_accepted"], json!(true));
    assert_eq!(payloads[1]["attachments"].as_array().unwrap().len(), 1);
    assert_eq!(payloads[1]["attachments"][0]["bytes"], json!(big_size));
    assert_eq!(payloads[1]["attachments"][0]["sha256"], json!(expected_sha));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn synchronous_preflight_blocks_invalid_attachments_before_staging_and_enforces_qq_reply_cap() {
    let dir = make_temp_dir("preflight");
    let state_dir = dir.join("state");
    let engine = build_test_engine(state_dir.clone(), "http://127.0.0.1:19899");
    let principal = engine.config.principals[0].clone();
    let caller = caller_ag();

    let ok_file = dir.join("ok.txt");
    fs::write(&ok_file, b"valid-bytes").unwrap();

    // 1) 33 attachments -> rejected at entry (0 rows staged)
    let refs_33: Vec<String> = (0..33)
        .map(|_| ok_file.to_string_lossy().into_owned())
        .collect();
    let err_33 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "text": "too many",
            "attachment_refs": refs_33,
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(err_33.code, "invalid_input");
    assert_eq!(count_messages(&state_dir), 0, "must NOT stage prepared row on 33 files");

    // 2) Non-existent path -> rejected at entry (0 rows staged)
    let err_missing = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "text": "missing",
            "attachment_refs": [dir.join("does_not_exist.mp4").to_string_lossy()],
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(err_missing.code, "invalid_input");
    assert_eq!(count_messages(&state_dir), 0);

    // 3) Sensitive file (.env) -> rejected at entry (0 rows staged)
    let env_file = dir.join(".env");
    fs::write(&env_file, b"SECRET=1").unwrap();
    let err_sens = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "text": "sensitive",
            "attachment_refs": [env_file.to_string_lossy()],
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(err_sens.code, "forbidden");
    assert_eq!(count_messages(&state_dir), 0);

    // 4) Batch path (`targets: [owner-private-chat]`) also preflights synchronously
    let err_batch = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "targets": [{ "binding_id": "owner-private-chat" }],
            "text": "batch missing",
            "attachment_refs": [dir.join("nope.wav").to_string_lossy()],
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(err_batch.code, "invalid_input");
    assert_eq!(count_messages(&state_dir), 0);

    // 5) in_reply_to an authentic QQ inbound message falls back to QQ (4-file cap enforced at entry!)
    let qq_principal = engine.config.principals[1].clone();
    let qq_sender = StoreIdentity {
        machine_id: "development".to_string(),
        host: "qq".to_string(),
        surface: "private".to_string(),
        conversation_id: "owner-private".to_string(),
    };
    let qq_in = handle_send_message(
        &engine,
        &qq_principal,
        &qq_sender,
        &json!({
            "target": {
                "machine_id": "development",
                "host": "antigravity",
                "surface": "desktop",
                "conversation_id": "plan21-ag-conv"
            },
            "origin": { "kind": "human_message", "channel": "qq", "source_ref": "qq-msg-1" },
            "text": "来自旧 QQ 的消息"
        }),
    )
    .await
    .unwrap();
    let qq_mid = qq_in["message"]["message_id"].as_str().unwrap().to_string();
    assert_eq!(count_messages(&state_dir), 1);

    let refs_5: Vec<String> = (0..5)
        .map(|_| ok_file.to_string_lossy().into_owned())
        .collect();
    let err_qq_5 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "in_reply_to": qq_mid,
            "text": "回复 QQ 传 5 个附件应被同步拦下",
            "attachment_refs": refs_5,
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(err_qq_5.code, "invalid_input");
    assert!(
        err_qq_5.message.contains("QQ") && err_qq_5.message.contains("4"),
        "expected QQ 4-file cap message, got: {}",
        err_qq_5.message
    );
    assert_eq!(
        count_messages(&state_dir),
        1,
        "QQ fallback rejection must NOT stage a prepared message"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn catlink_413_and_507_settle_as_failed_before_send_with_sanitized_bridge_error_detail() {
    let dir = make_temp_dir("reject-413-507");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();

    let srv = tokio::spawn(async move {
        let cases = [
            (
                "413 Payload Too Large",
                json!({"ok": false, "error_code": "ATTACHMENT_TOO_LARGE", "error_message": "超过单件 4 GiB 限制"}).to_string(),
            ),
            (
                "507 Insufficient Storage",
                json!({"ok": false, "error_code": "INSUFFICIENT_DISK_SPACE", "error_message": "磁盘余量不足 512 MiB"}).to_string(),
            ),
            (
                "507 Insufficient Storage",
                json!({
                    "ok": false,
                    "error_code": "DISK_FULL",
                    "error_message": "ENOSPC C:\\Users\\Alice\\vault.bin Bearer secret_tok_999 at media-store.mjs:1231"
                })
                .to_string(),
            ),
        ];
        for (status_line, body) in cases {
            let (mut sock, _) = listener.accept().await.unwrap();
            let _ = read_http_json_body(&mut sock).await;
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let engine = build_test_engine(dir.join("state"), &format!("http://127.0.0.1:{port}"));
    let principal = engine.config.principals[0].clone();
    let caller = caller_ag();

    let f = dir.join("clip.wav");
    fs::write(&f, b"wav-sample").unwrap();

    let s1 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "dedupe_key": "plan21-413",
            "text": "test 413",
            "attachment_refs": [f.to_string_lossy()],
        }),
    )
    .await
    .unwrap();
    let m1 = s1["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;

    let g1 = handle_get_message(&engine, &caller, &json!({ "message_id": m1 }))
        .await
        .unwrap();
    assert_eq!(g1["delivery"]["status"], json!("failed_before_send"));
    assert_eq!(g1["delivery"]["error"]["code"], json!("catlink_bridge_rejected"));
    let msg1 = g1["delivery"]["error"]["message"].as_str().unwrap();
    assert!(msg1.contains("413") && msg1.contains("ATTACHMENT_TOO_LARGE"), "got {msg1}");

    let s2 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "dedupe_key": "plan21-507",
            "text": "test 507",
            "attachment_refs": [f.to_string_lossy()],
        }),
    )
    .await
    .unwrap();
    let m2 = s2["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;

    let g2 = handle_get_message(&engine, &caller, &json!({ "message_id": m2 }))
        .await
        .unwrap();
    assert_eq!(g2["delivery"]["status"], json!("failed_before_send"));
    assert_eq!(g2["delivery"]["error"]["code"], json!("catlink_bridge_rejected"));
    let msg2 = g2["delivery"]["error"]["message"].as_str().unwrap();
    assert!(msg2.contains("507") && msg2.contains("INSUFFICIENT_DISK_SPACE") && msg2.contains("512 MiB"), "got {msg2}");

    let s3 = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "dedupe_key": "plan21-507-redact",
            "text": "test 507 redaction",
            "attachment_refs": [f.to_string_lossy()],
        }),
    )
    .await
    .unwrap();
    let m3 = s3["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;

    let g3 = handle_get_message(&engine, &caller, &json!({ "message_id": m3 }))
        .await
        .unwrap();
    assert_eq!(g3["delivery"]["status"], json!("failed_before_send"));
    assert_eq!(g3["delivery"]["error"]["code"], json!("catlink_bridge_rejected"));
    let msg3 = g3["delivery"]["error"]["message"].as_str().unwrap();
    assert!(msg3.contains("507") && msg3.contains("[DISK_FULL]"), "got {msg3}");
    assert!(
        !msg3.contains("Alice") && !msg3.contains("Bearer") && !msg3.contains("media-store.mjs"),
        "persisted delivery error must strip paths/tokens/stacks: {msg3}"
    );

    srv.await.expect("mock bridge finished");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn cleanup_capture_honors_cooperative_cancel_deadline_and_aggregate_byte_cap() {
    let dir = make_temp_dir("cleanup-budget");
    let f1 = dir.join("a.bin");
    let f2 = dir.join("b.bin");
    fs::write(&f1, vec![0x11u8; 200_000]).unwrap();
    fs::write(&f2, vec![0x22u8; 200_000]).unwrap();
    let refs = vec![
        f1.to_string_lossy().into_owned(),
        f2.to_string_lossy().into_owned(),
    ];
    let state_dir = dir.join("state");
    fs::create_dir_all(&state_dir).unwrap();

    // 1) Aggregate cap exceeded across multiple files -> rejected in Pass 1 before hashing
    let err_cap = capture_cleanup_spec_with_budget(
        &refs,
        &[],
        &state_dir,
        300_000,
        Some(350_000),
        None,
        None,
        "g-cap".to_string(),
        vec!["m-cap".to_string()],
    )
    .unwrap_err();
    assert_eq!(err_cap.code, "invalid_input");

    // 2) Duplicate references to the same file still count toward aggregate cap
    let dup_refs = vec![
        f1.to_string_lossy().into_owned(),
        f1.to_string_lossy().into_owned(),
    ];
    let err_dup = capture_cleanup_spec_with_budget(
        &dup_refs,
        &[],
        &state_dir,
        300_000,
        Some(350_000),
        None,
        None,
        "g-dup".to_string(),
        vec!["m-dup".to_string()],
    )
    .unwrap_err();
    assert_eq!(err_dup.code, "invalid_input");

    // 3) Pre-set cooperative cancel flag aborts immediately without hashing
    let cancelled = AtomicBool::new(true);
    let err_cancel = capture_cleanup_spec_with_budget(
        &refs,
        &[],
        &state_dir,
        300_000,
        Some(500_000),
        Some(&cancelled),
        None,
        "g-cancel".to_string(),
        vec!["m-cancel".to_string()],
    )
    .unwrap_err();
    assert_eq!(err_cancel.code, "attachment_validation_cancelled");

    // 4) Expired request deadline aborts immediately with clear guidance
    let expired = Instant::now() - Duration::from_secs(1);
    let err_dl = capture_cleanup_spec_with_budget(
        &refs,
        &[],
        &state_dir,
        300_000,
        Some(500_000),
        None,
        Some(expired),
        "g-dl".to_string(),
        vec!["m-dl".to_string()],
    )
    .unwrap_err();
    assert_eq!(err_dl.code, "attachment_validation_timeout");
    assert!(
        err_dl.message.contains("保留原件") && err_dl.message.contains("不要移动或删除"),
        "timeout guidance should warn keeping original in place until downloaded: {}",
        err_dl.message
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn pin_wait_cancel_and_short_deadline_abort_single_and_batch_with_zero_rows_and_intact_source() {
    let dir = make_temp_dir("pin-barrier-cancel");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let post_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let post_count_srv = Arc::clone(&post_count);

    let srv = tokio::spawn(async move {
        // Expect ONLY 1 POST from the final normal send; cancelled & timed-out sends must produce 0 POSTs.
        let (mut sock, _) = listener.accept().await.unwrap();
        let payload = read_http_json_body(&mut sock).await;
        post_count_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let mid = payload["message_id"].as_str().unwrap().to_string();
        let did = payload["delivery_id"].as_str().unwrap().to_string();
        let body = json!({
            "status": "accepted",
            "message_id": mid,
            "delivery_id": did,
            "receipt_id": "rcpt-plan21-after-pin",
            "persisted_at": "2026-12-29T00:15:00.000Z"
        })
        .to_string();
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes()).await;
    });

    let state_dir = dir.join("state");
    let engine = build_test_engine(state_dir.clone(), &format!("http://127.0.0.1:{port}"));
    let principal = engine.config.principals[0].clone();
    let caller = caller_ag();

    let src = dir.join("pinned_asset.bin");
    fs::write(&src, b"important-source-bytes").unwrap();
    let canon_key = normalize_path_key(&fs::canonicalize(&src).unwrap());

    // 1) Single-target send blocked on active cleaner reservation -> cancelled via ctx.cancel BEFORE release
    {
        let reserve = engine
            .try_reserve_attachment_cleanup(&canon_key)
            .expect("cleaner reservation acquired");
        let cancel_tok = CancellationToken::new();
        let eng_c = Arc::clone(&engine);
        let prin_c = principal.clone();
        let caller_c = caller.clone();
        let src_s = src.to_string_lossy().into_owned();
        let tok_c = cancel_tok.clone();
        let send_task = tokio::spawn(async move {
            handle_send_message_with_cancel(
                &eng_c,
                &prin_c,
                &caller_c,
                &json!({
                    "target": { "binding_id": "owner-private-chat" },
                    "dedupe_key": "plan21-pin-cancel-single",
                    "text": "should cancel while waiting pin",
                    "attachment_refs": [src_s],
                    "cleanup_after_accepted": true,
                }),
                tok_c,
                None,
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        cancel_tok.cancel();
        let err = send_task.await.unwrap().unwrap_err();
        drop(reserve);
        assert_eq!(err.code, "request_cancelled");
        assert_eq!(count_messages(&state_dir), 0, "cancelled single send must stage 0 rows");
        assert!(src.exists(), "source file must remain intact after cancelled send");
    }

    // 2) Batch `targets: [single]` blocked on active cleaner reservation -> hits unified short deadline
    {
        let reserve = engine
            .try_reserve_attachment_cleanup(&canon_key)
            .expect("cleaner reservation acquired for batch");
        let eng_b = Arc::clone(&engine);
        let prin_b = principal.clone();
        let caller_b = caller.clone();
        let src_s = src.to_string_lossy().into_owned();
        let short_deadline = Instant::now() + Duration::from_millis(120);
        let send_task = tokio::spawn(async move {
            handle_send_message_with_cancel(
                &eng_b,
                &prin_b,
                &caller_b,
                &json!({
                    "targets": [{ "binding_id": "owner-private-chat" }],
                    "dedupe_key": "plan21-pin-timeout-batch",
                    "text": "should timeout while waiting pin",
                    "attachment_refs": [src_s],
                    "cleanup_after_accepted": true,
                }),
                CancellationToken::new(),
                Some(short_deadline),
            )
            .await
        });
        let err = send_task.await.unwrap().unwrap_err();
        drop(reserve);
        assert_eq!(err.code, "attachment_validation_timeout");
        assert_eq!(count_messages(&state_dir), 0, "timed-out batch send must stage 0 rows");
        assert!(src.exists(), "source file must remain intact after timed-out batch send");
    }

    dispatch_pending_once(&engine).await;
    assert_eq!(post_count.load(std::sync::atomic::Ordering::SeqCst), 0);

    // 3) Strict native HTTP attachment_refs validation: non-array or non-string item -> invalid_input, 0 rows
    let err_non_arr = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "text": "bad refs non-array",
            "attachment_refs": src.to_string_lossy(),
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(err_non_arr.code, "invalid_input");

    let err_bad_item = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "text": "bad refs mixed",
            "attachment_refs": [src.to_string_lossy(), 12345],
        }),
    )
    .await
    .unwrap_err();
    assert_eq!(err_bad_item.code, "invalid_input");
    assert_eq!(count_messages(&state_dir), 0);

    // 4) Normal path after reservation released succeeds cleanly with exactly 1 POST
    let ok_res = handle_send_message_with_cancel(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": { "binding_id": "owner-private-chat" },
            "dedupe_key": "plan21-pin-normal-ok",
            "text": "normal after barrier released",
            "attachment_refs": [src.to_string_lossy()],
        }),
        CancellationToken::new(),
        None,
    )
    .await
    .expect("normal path after barrier must succeed");
    let ok_mid = ok_res["message"]["message_id"].as_str().unwrap().to_string();
    dispatch_pending_once(&engine).await;
    srv.await.expect("mock bridge finished");
    assert_eq!(post_count.load(std::sync::atomic::Ordering::SeqCst), 1);
    let got_ok = handle_get_message(&engine, &caller, &json!({ "message_id": ok_mid }))
        .await
        .unwrap();
    assert_eq!(got_ok["delivery"]["status"], json!("accepted"));
    assert!(src.exists(), "normal send without cleanup_after_accepted keeps source intact");

    // 5) Shared batch cancellation boundary: prior single send to model A with dedupe_key `K:1`,
    //    then batch `K` to `[A, B]` cancelled BEFORE commit -> A's pre-existing single send
    //    (non-batch message_id) MUST NOT disarm cancellation guard for B; B must get 0 new rows.
    let target_a = json!({
        "machine_id": "development",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "plan21-model-a"
    });
    let target_b = json!({
        "machine_id": "development",
        "host": "antigravity",
        "surface": "desktop",
        "conversation_id": "plan21-model-b"
    });
    let prior_single = handle_send_message(
        &engine,
        &principal,
        &caller,
        &json!({
            "target": target_a,
            "dedupe_key": "shared-k:1",
            "text": "same-content-for-batch-collision",
            "attachment_refs": [src.to_string_lossy()],
        }),
    )
    .await
    .expect("prior single send K:1 to A must succeed");
    let prior_mid = prior_single["message"]["message_id"]
        .as_str()
        .unwrap()
        .to_string();
    let rows_before_batch = count_messages(&state_dir);

    // Deterministically reproduce: pass pin -> block on idx==0 store lock -> cancel -> release store lock.
    // idx==0 hits pre-existing single send `shared-k:1` (duplicate, non-batch message_id) and skips cancel,
    // so `batch_has_committed` MUST stay false and idx==1 (target B) MUST abort with `request_cancelled` (0 new rows).
    let reserve_batch = engine
        .try_reserve_attachment_cleanup(&canon_key)
        .expect("reserve pin for batch collision test");
    let cancel_after_pin = CancellationToken::new();
    let eng_bc = Arc::clone(&engine);
    let prin_bc = principal.clone();
    let caller_bc = caller.clone();
    let src_bc = src.to_string_lossy().into_owned();
    let tok_bc = cancel_after_pin.clone();
    let batch_task = tokio::spawn(async move {
        handle_send_message_with_cancel(
            &eng_bc,
            &prin_bc,
            &caller_bc,
            &json!({
                "targets": [target_a, target_b],
                "dedupe_key": "shared-k",
                "text": "same-content-for-batch-collision",
                "attachment_refs": [src_bc],
            }),
            tok_bc,
            None,
        )
        .await
    });
    // Wait until batch_task passes `has_any_prior_member` and parks on pin reservation.
    tokio::time::sleep(Duration::from_millis(80)).await;
    // Hold CoreStore lock, release pin so batch_task proceeds and parks right at idx==0 store.stage_message.
    let store_lock = engine.lock_store();
    drop(reserve_batch);
    tokio::time::sleep(Duration::from_millis(80)).await;
    // Cancel while parked on idx==0 store lock, then release lock so idx==0 runs duplicate and idx==1 checks guard.
    cancel_after_pin.cancel();
    drop(store_lock);

    let batch_err = batch_task.await.unwrap().unwrap_err();
    assert_eq!(batch_err.code, "request_cancelled");
    assert_eq!(
        count_messages(&state_dir),
        rows_before_batch,
        "hitting prior single K:1 on A must NOT allow cancelled batch to stage new message for B"
    );
    let prior_still_there = handle_get_message(&engine, &caller, &json!({ "message_id": prior_mid }))
        .await
        .unwrap();
    assert_eq!(prior_still_there["message"]["message_id"], json!(prior_mid));

    let _ = fs::remove_dir_all(&dir);
}
