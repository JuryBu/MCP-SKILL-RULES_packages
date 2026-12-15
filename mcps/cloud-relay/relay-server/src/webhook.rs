use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::time::timeout;

use crate::config::read_rss_kb;
use crate::crypto::{
    encrypt_relay_payload, random_hex, verify_github_signature, verify_health_auth_token,
};
use crate::protocol::{now_ms, PlainPayload, RelayEnvelope, SenderDisplay};
use crate::server::ServerState;
use crate::storage::StoreEnvelopeOutcome;

const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 1024 * 1024; // 1 MiB
const HTTP_HEADER_TIMEOUT: Duration = Duration::from_secs(5);
const HTTP_BODY_TIMEOUT: Duration = Duration::from_secs(10);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);

async fn shutdown_with_timeout<W: AsyncWrite + Unpin>(stream: &mut W) {
    let _ = timeout(SHUTDOWN_TIMEOUT, stream.shutdown()).await;
}

struct HttpHead {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    initial_body: Vec<u8>,
}

struct HttpRequest {
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

pub async fn handle_http_connection<S>(
    state: Arc<ServerState>,
    mut stream: S,
    peer_addr: SocketAddr,
    prefix: [u8; 5],
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let is_loopback = peer_addr.ip().is_loopback();
    let Ok(head) = read_http_head(&mut stream, prefix).await else {
        // Silent close on malformed or timed-out probes.
        shutdown_with_timeout(&mut stream).await;
        return;
    };

    let clean_path = head.path.split('?').next().unwrap_or(head.path.as_str());

    if head.method == "GET" && clean_path == "/healthz" {
        let authorized = is_loopback
            || head
                .headers
                .get("x-relay-auth")
                .map(|val| verify_health_auth_token(&state.config.cluster_secret, val))
                .unwrap_or(false);
        if !authorized {
            // Aliyun ICP / public port-80 scanner immunity: silently drop without sending HTTP headers.
            shutdown_with_timeout(&mut stream).await;
            return;
        }

        let manifest = state.cluster.current_manifest().await;
        let node_state = manifest.node_state(state.cluster.node_id());
        let stats = state.storage.stats().unwrap_or_default();
        let body = serde_json::json!({
            "ok": true,
            "node_id": state.cluster.node_id(),
            "state": node_state.as_str(),
            "epoch": manifest.epoch,
            "stored_messages": stats.stored_messages,
            "stored_bundles": stats.stored_bundles,
            "rss_kb": read_rss_kb(),
        });
        let _ = write_json_response(&mut stream, 200, "OK", &body).await;
        shutdown_with_timeout(&mut stream).await;
        return;
    }

    if head.method == "POST" {
        if let Some(hook_token) = clean_path.strip_prefix("/hook/") {
            if !hook_token.is_empty() && !hook_token.contains('/') {
                let hook_token_owned = hook_token.to_string();
                handle_webhook_post(&state, &mut stream, is_loopback, &hook_token_owned, head).await;
                shutdown_with_timeout(&mut stream).await;
                return;
            }
        }
    }

    // Any unknown public GET/POST probe is silently dropped (zero HTTP fingerprint).
    if is_loopback {
        let body = serde_json::json!({ "ok": false, "error": "NOT_FOUND" });
        let _ = write_json_response(&mut stream, 404, "Not Found", &body).await;
    }
    shutdown_with_timeout(&mut stream).await;
}

async fn handle_webhook_post<S: AsyncRead + AsyncWrite + Unpin>(
    state: &Arc<ServerState>,
    stream: &mut S,
    is_loopback: bool,
    hook_token: &str,
    head: HttpHead,
) {
    // Authenticate webhook token BEFORE allocating or reading any request body (prevents unauth OOM)
    let hook = match state.storage.get_webhook(hook_token) {
        Ok(Some(h)) => h,
        Ok(None) => {
            if is_loopback {
                let _ = write_json_response(
                    stream,
                    404,
                    "Not Found",
                    &serde_json::json!({ "ok": false, "error": "UNKNOWN_HOOK" }),
                )
                .await;
            }
            return;
        }
        Err(e) => {
            let _ = write_json_response(
                stream,
                500,
                "Internal Server Error",
                &serde_json::json!({ "ok": false, "error": e }),
            )
            .await;
            return;
        }
    };

    let body = match read_http_body(stream, &head.headers, head.initial_body).await {
        Ok(b) => b,
        Err(e) => {
            let _ = write_json_response(
                stream,
                400,
                "Bad Request",
                &serde_json::json!({ "ok": false, "error": e }),
            )
            .await;
            return;
        }
    };
    let req = &HttpRequest {
        headers: head.headers,
        body,
    };

    if let Some(gh_secret) = hook.github_secret.as_deref() {
        let sig_ok = req
            .headers
            .get("x-hub-signature-256")
            .map(|sig| verify_github_signature(gh_secret, &req.body, sig))
            .unwrap_or(false);
        if !sig_ok {
            let _ = write_json_response(
                stream,
                401,
                "Unauthorized",
                &serde_json::json!({ "ok": false, "error": "INVALID_SIGNATURE" }),
            )
            .await;
            return;
        }
    }

    let node_state = state.cluster.current_state().await;
    if node_state.rejects_new_writes() {
        let _ = write_json_response(
            stream,
            503,
            "Service Unavailable",
            &serde_json::json!({ "ok": false, "error": "NODE_DRAINING" }),
        )
        .await;
        return;
    }

    let now = now_ms();
    let external_event_id = req
        .headers
        .get("x-github-delivery")
        .or_else(|| req.headers.get("x-event-id"))
        .or_else(|| req.headers.get("x-request-id"))
        .cloned()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("ext_{}", random_hex(12)));

    let msg_id = format!("msg_ext_{}", random_hex(12));
    let from_peer = format!("webhook:{}", state.config.node_id);
    let dedupe_key = format!("hook:{}:{}", hook.target_entity, external_event_id);

    let event_type = req
        .headers
        .get("x-github-event")
        .or_else(|| req.headers.get("x-event-type"))
        .cloned();
    let content_type = req.headers.get("content-type").cloned();

    let plain = PlainPayload {
        op: "external_event".to_string(),
        source: format!("webhook/{}", state.config.node_id),
        recipients: vec![hook.target_entity.clone()],
        in_reply_to: None,
        body: String::from_utf8_lossy(&req.body).into_owned(),
        meta: serde_json::json!({
            "external_event_id": external_event_id,
            "event_type": event_type,
            "content_type": content_type,
            "received_at_ms": now,
        }),
        bundle_ref: None,
        sender_display: SenderDisplay {
            title: event_type
                .map(|t| format!("Webhook ({t})"))
                .unwrap_or_else(|| "Webhook Event".to_string()),
            host: "webhook".to_string(),
            machine_id: state.config.node_id.clone(),
        },
    };

    let plain_bytes = match serde_json::to_vec(&plain) {
        Ok(b) => b,
        Err(e) => {
            let _ = write_json_response(
                stream,
                500,
                "Internal Server Error",
                &serde_json::json!({ "ok": false, "error": format!("encode error: {e}") }),
            )
            .await;
            return;
        }
    };

    let encrypted = match encrypt_relay_payload(
        &state.config.cluster_secret,
        &msg_id,
        &from_peer,
        &hook.target_entity,
        "external_event",
        now,
        "none",
        &plain_bytes,
    ) {
        Ok(enc) => enc,
        Err(e) => {
            let _ = write_json_response(
                stream,
                500,
                "Internal Server Error",
                &serde_json::json!({ "ok": false, "error": e }),
            )
            .await;
            return;
        }
    };

    let envelope = RelayEnvelope {
        req_id: format!("hook_{}", random_hex(8)),
        msg_id: msg_id.clone(),
        dedupe_key,
        from_peer,
        from_machine: state.config.node_id.clone(),
        target_entity: hook.target_entity.clone(),
        origin_kind: "external_event".to_string(),
        external_event_id: Some(external_event_id),
        created_at_ms: now,
        ttl_sec: state.config.ttl_days.saturating_mul(86_400),
        compression: "none".to_string(),
        nonce_hex: encrypted.nonce_hex,
        ciphertext_b64: encrypted.ciphertext_b64,
        plain_sha256: encrypted.plain_sha256,
        backfill: false,
        drain_handoff: false,
        node_id: Some(state.config.node_id.clone()),
        node_seq: 0,
        access_token: None,
        from_uid: None,
        enc_scheme: None,
        key_epoch: None,
        key_id: None,
        msg_salt_hex: None,
        sender_device_cert: None,
        sender_sig_hex: None,
    };

    match state.storage.store_envelope(envelope) {
        Ok(StoreEnvelopeOutcome::Stored(stored)) => {
            state.cluster.fanout_envelope(&stored, None).await;
            let _ = write_json_response(
                stream,
                202,
                "Accepted",
                &serde_json::json!({
                    "ok": true,
                    "msg_id": stored.msg_id,
                    "node_seq": stored.node_seq,
                }),
            )
            .await;
        }
        Ok(StoreEnvelopeOutcome::Duplicate {
            msg_id: existing_id,
            node_seq,
        }) => {
            let _ = write_json_response(
                stream,
                202,
                "Accepted",
                &serde_json::json!({
                    "ok": true,
                    "duplicate": true,
                    "msg_id": existing_id,
                    "node_seq": node_seq,
                }),
            )
            .await;
        }
        Ok(StoreEnvelopeOutcome::Tombstoned) => {
            let _ = write_json_response(
                stream,
                410,
                "Gone",
                &serde_json::json!({ "ok": false, "error": "TOMBSTONED" }),
            )
            .await;
        }
        Err(e) => {
            let _ = write_json_response(
                stream,
                500,
                "Internal Server Error",
                &serde_json::json!({ "ok": false, "error": e }),
            )
            .await;
        }
    }
}

async fn read_http_head<R: AsyncRead + Unpin>(
    stream: &mut R,
    prefix: [u8; 5],
) -> Result<HttpHead, String> {
    let mut buf = Vec::with_capacity(1024);
    buf.extend_from_slice(&prefix);

    let header_end = timeout(HTTP_HEADER_TIMEOUT, async {
        let mut tmp = [0u8; 2048];
        loop {
            if let Some(pos) = find_header_end(&buf) {
                return Ok::<usize, String>(pos);
            }
            if buf.len() >= MAX_HEADER_BYTES {
                return Err("HTTP header exceeds limit".to_string());
            }
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|e| format!("read header error: {e}"))?;
            if n == 0 {
                return Err("unexpected EOF while reading HTTP header".to_string());
            }
            buf.extend_from_slice(&tmp[..n]);
        }
    })
    .await
    .map_err(|_| "HTTP header timeout".to_string())??;

    let header_str = std::str::from_utf8(&buf[..header_end])
        .map_err(|_| "invalid UTF-8 in HTTP header".to_string())?;
    let mut lines = header_str.split("\r\n");
    let request_line = lines.next().ok_or("missing HTTP request line")?;
    let mut req_parts = request_line.split_whitespace();
    let method = req_parts
        .next()
        .ok_or("missing HTTP method")?
        .to_string();
    let path = req_parts.next().ok_or("missing HTTP target")?.to_string();

    let mut headers = BTreeMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let body_start = header_end + 4;
    let initial_body = buf[body_start..].to_vec();

    Ok(HttpHead {
        method,
        path,
        headers,
        initial_body,
    })
}

async fn read_http_body<R: AsyncRead + Unpin>(
    stream: &mut R,
    headers: &BTreeMap<String, String>,
    mut body: Vec<u8>,
) -> Result<Vec<u8>, String> {
    let is_chunked = headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);

    if is_chunked {
        let decoded = timeout(HTTP_BODY_TIMEOUT, read_chunked_body(stream, body))
            .await
            .map_err(|_| "chunked body timeout".to_string())??;
        body = decoded;
    } else if let Some(cl_str) = headers.get("content-length") {
        let content_len = cl_str
            .parse::<usize>()
            .map_err(|_| "invalid content-length".to_string())?;
        if content_len > MAX_BODY_BYTES {
            return Err("HTTP body exceeds 1 MiB limit".to_string());
        }
        if body.len() > content_len {
            body.truncate(content_len);
        }
        // Stream incrementally in 16 KiB chunks (zero pre-allocation of declared Content-Length)
        let mut tmp = [0u8; 16 * 1024];
        timeout(HTTP_BODY_TIMEOUT, async {
            while body.len() < content_len {
                let want = (content_len - body.len()).min(tmp.len());
                let n = stream
                    .read(&mut tmp[..want])
                    .await
                    .map_err(|e| format!("HTTP body read error: {e}"))?;
                if n == 0 {
                    return Err("unexpected EOF while reading HTTP body".to_string());
                }
                body.extend_from_slice(&tmp[..n]);
            }
            Ok::<(), String>(())
        })
        .await
        .map_err(|_| "HTTP body timeout".to_string())??;
    } else if body.len() > MAX_BODY_BYTES {
        return Err("HTTP body exceeds 1 MiB limit".to_string());
    }

    Ok(body)
}

async fn read_chunked_body<R: AsyncRead + Unpin>(
    stream: &mut R,
    mut raw: Vec<u8>,
) -> Result<Vec<u8>, String> {
    let mut decoded = Vec::new();
    let mut cursor = 0usize;
    let mut tmp = [0u8; 4096];

    loop {
        // Ensure we have the chunk size line terminated by \r\n
        let line_end = loop {
            if let Some(rel) = find_crlf(&raw[cursor..]) {
                break cursor + rel;
            }
            if raw.len() > MAX_BODY_BYTES + 4096 {
                return Err("chunked stream exceeds limit".to_string());
            }
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|e| format!("chunked read error: {e}"))?;
            if n == 0 {
                return Err("unexpected EOF in chunked body".to_string());
            }
            raw.extend_from_slice(&tmp[..n]);
        };

        let size_line = std::str::from_utf8(&raw[cursor..line_end])
            .map_err(|_| "invalid chunk size line".to_string())?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size =
            usize::from_str_radix(hex_part, 16).map_err(|_| "invalid hex chunk size".to_string())?;
        cursor = line_end + 2;

        if chunk_size == 0 {
            break;
        }
        if decoded.len().saturating_add(chunk_size) > MAX_BODY_BYTES {
            return Err("chunked body exceeds 1 MiB limit".to_string());
        }

        let needed = cursor + chunk_size + 2;
        while raw.len() < needed {
            let n = stream
                .read(&mut tmp)
                .await
                .map_err(|e| format!("chunked data read error: {e}"))?;
            if n == 0 {
                return Err("unexpected EOF inside chunk data".to_string());
            }
            raw.extend_from_slice(&tmp[..n]);
        }

        decoded.extend_from_slice(&raw[cursor..cursor + chunk_size]);
        cursor = needed;
    }

    Ok(decoded)
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn find_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(2).position(|w| w == b"\r\n")
}

async fn write_json_response<W: AsyncWrite + Unpin>(
    stream: &mut W,
    status_code: u16,
    reason: &str,
    body: &serde_json::Value,
) -> std::io::Result<()> {
    let payload = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let header = format!(
        "HTTP/1.1 {status_code} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(&payload).await?;
    stream.flush().await
}
