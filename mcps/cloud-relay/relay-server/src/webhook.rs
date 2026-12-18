use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use rand_core::{OsRng, RngCore};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::time::timeout;

use crate::config::read_rss_kb;
use crate::crypto::{
    encrypt_relay_payload, random_hex, verify_github_signature, verify_health_auth_token,
};
use crate::domain_crypto::seal_webhook_envelope_v3;
use crate::domain_protocol::GUEST_WEBHOOK_MAX_BODY_BYTES;
use crate::protocol::{now_ms, PlainPayload, RelayEnvelope, SenderDisplay};
use crate::server::ServerState;
use crate::social_crypto::hex_to_array;
use crate::storage::StoreEnvelopeOutcome;
use crate::tenant_storage::TenantStoreEnvelopeOutcome;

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
        let st_stats = Arc::clone(&state.storage);
        let stats = tokio::task::spawn_blocking(move || st_stats.stats())
            .await
            .ok()
            .and_then(|r| r.ok())
            .unwrap_or_default();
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
    // Tenant isolated webhook path: `thk_<32_hex>` (sealed to tenant account_x25519_pk, bounded Semaphore(8) & <=192 KiB)
    if hook_token.starts_with("thk_") {
        handle_tenant_webhook_post(state, stream, is_loopback, hook_token, head).await;
        return;
    }

    // Authenticate webhook token BEFORE allocating or reading any request body (prevents unauth OOM)
    let st_hook = Arc::clone(&state.storage);
    let token_owned = hook_token.to_string();
    let hook_res = tokio::task::spawn_blocking(move || st_hook.get_webhook(&token_owned))
        .await
        .unwrap_or_else(|e| Err(format!("join error: {e}")));
    let hook = match hook_res {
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
            let (status, reason) = if e.contains("exceeds") {
                (413, "Payload Too Large")
            } else {
                (400, "Bad Request")
            };
            let _ = write_json_response(
                stream,
                status,
                reason,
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
        eph_x25519_pk: None,
    };

    let st_store = Arc::clone(&state.storage);
    let store_res = tokio::task::spawn_blocking(move || st_store.store_envelope(envelope))
        .await
        .unwrap_or_else(|e| Err(format!("join error: {e}")));
    match store_res {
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

async fn handle_tenant_webhook_post<S: AsyncRead + AsyncWrite + Unpin>(
    state: &Arc<ServerState>,
    stream: &mut S,
    is_loopback: bool,
    hook_token: &str,
    head: HttpHead,
) {
    let hook = match state.domain.storage.get_tenant_webhook(hook_token) {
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

    let Some(tenant) = state.domain.storage.get_tenant(&hook.tenant_uid).ok().flatten() else {
        let _ = write_json_response(
            stream,
            403,
            "Forbidden",
            &serde_json::json!({ "ok": false, "error": "TENANT_KICKED" }),
        )
        .await;
        return;
    };
    if tenant.status != "active" || tenant.scope != "full_tenant" {
        let _ = write_json_response(
            stream,
            403,
            "Forbidden",
            &serde_json::json!({ "ok": false, "error": "NAMESPACE_FORBIDDEN" }),
        )
        .await;
        return;
    }
    if let Ok(Some(topo)) = state.domain.storage.get_domain_topology() {
        if topo.revoked_tenants.iter().any(|u| u == &hook.tenant_uid)
            || topo.local_blocked_uids.iter().any(|u| u == &hook.tenant_uid)
        {
            let _ = write_json_response(
                stream,
                403,
                "Forbidden",
                &serde_json::json!({ "ok": false, "error": "TENANT_KICKED" }),
            )
            .await;
            return;
        }
    }

    let Ok(_permit) = state.domain.webhook_sem.clone().try_acquire_owned() else {
        let _ = write_json_response(
            stream,
            429,
            "Too Many Requests",
            &serde_json::json!({ "ok": false, "error": "WEBHOOK_CONCURRENCY_BUSY" }),
        )
        .await;
        return;
    };

    let body = match read_http_body_with_limit(
        stream,
        &head.headers,
        head.initial_body,
        GUEST_WEBHOOK_MAX_BODY_BYTES,
    )
    .await
    {
        Ok(b) => b,
        Err(e) => {
            let (status, reason) = if e.contains("exceeds") {
                (413, "Payload Too Large")
            } else {
                (400, "Bad Request")
            };
            let _ = write_json_response(
                stream,
                status,
                reason,
                &serde_json::json!({ "ok": false, "error": e }),
            )
            .await;
            return;
        }
    };

    if let Some(gh_secret) = hook.github_secret.as_deref() {
        let sig_ok = head
            .headers
            .get("x-hub-signature-256")
            .map(|sig| verify_github_signature(gh_secret, &body, sig))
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
    let external_event_id = head
        .headers
        .get("x-github-delivery")
        .or_else(|| head.headers.get("x-event-id"))
        .or_else(|| head.headers.get("x-request-id"))
        .cloned()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("ext_{}", random_hex(12)));
    let msg_id = format!("msg_twh_{}", random_hex(12));
    let from_peer = format!("webhook:{}", state.config.node_id);
    let dedupe_key = format!("thook:{}:{}", hook.target_entity, external_event_id);
    let event_type = head
        .headers
        .get("x-github-event")
        .or_else(|| head.headers.get("x-event-type"))
        .cloned();
    let content_type = head.headers.get("content-type").cloned();

    let plain = PlainPayload {
        op: "external_event".to_string(),
        source: format!("webhook/{}", state.config.node_id),
        recipients: vec![hook.target_entity.clone()],
        in_reply_to: None,
        body: String::from_utf8_lossy(&body).into_owned(),
        meta: serde_json::json!({
            "external_event_id": external_event_id,
            "event_type": event_type,
            "content_type": content_type,
            "received_at_ms": now,
            "sealed_v3": true,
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
    // Prevent JSON-escape + Base64 expansion from exceeding 256 KiB guest envelope cap (poison-pill DoS defense)
    if plain_bytes.len() > 180 * 1024 {
        let _ = write_json_response(
            stream,
            413,
            "Payload Too Large",
            &serde_json::json!({ "ok": false, "error": "encoded webhook payload exceeds 180 KiB sealed limit" }),
        )
        .await;
        return;
    }

    let Ok(acct_x25519_pk) = hex_to_array::<32>(&hook.account_x25519_pk, "account_x25519_pk") else {
        let _ = write_json_response(
            stream,
            500,
            "Internal Server Error",
            &serde_json::json!({ "ok": false, "error": "INVALID_ACCOUNT_X25519_PK" }),
        )
        .await;
        return;
    };
    let mut eph_sk = [0u8; 32];
    let mut msg_salt = [0u8; 16];
    let mut nonce12 = [0u8; 12];
    OsRng.fill_bytes(&mut eph_sk);
    OsRng.fill_bytes(&mut msg_salt);
    OsRng.fill_bytes(&mut nonce12);

    let sealed = match seal_webhook_envelope_v3(
        &acct_x25519_pk,
        &hook.domain_id,
        &hook.tenant_uid,
        &hook.target_entity,
        &msg_id,
        now,
        &plain_bytes,
        eph_sk,
        &msg_salt,
        &nonce12,
    ) {
        Ok(s) => s,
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
        req_id: format!("thook_{}", random_hex(8)),
        msg_id: msg_id.clone(),
        dedupe_key,
        from_peer,
        from_machine: state.config.node_id.clone(),
        target_entity: hook.target_entity.clone(),
        origin_kind: "external_event".to_string(),
        external_event_id: Some(external_event_id),
        created_at_ms: now,
        ttl_sec: state.config.social_retention_days.saturating_mul(86_400),
        compression: "none".to_string(),
        nonce_hex: sealed.nonce_hex,
        ciphertext_b64: sealed.ciphertext_b64,
        plain_sha256: sealed.plain_sha256,
        backfill: false,
        drain_handoff: false,
        node_id: Some(state.config.node_id.clone()),
        node_seq: 0,
        access_token: None,
        from_uid: None,
        enc_scheme: Some("v3_webhook_sealed".to_string()),
        key_epoch: None,
        key_id: None,
        msg_salt_hex: Some(sealed.msg_salt_hex),
        sender_device_cert: None,
        sender_sig_hex: None,
        eph_x25519_pk: Some(sealed.eph_x25519_pk),
    };
    let final_env_len = serde_json::to_vec(&envelope).map(|v| v.len()).unwrap_or(usize::MAX);
    if final_env_len > crate::social_protocol::SOCIAL_MAX_ENVELOPE_BYTES {
        let _ = write_json_response(
            stream,
            413,
            "Payload Too Large",
            &serde_json::json!({ "ok": false, "error": "sealed webhook envelope exceeds 256 KiB frame cap" }),
        )
        .await;
        return;
    }

    let ts = Arc::clone(&state.domain.storage);
    let t_uid = hook.tenant_uid.clone();
    let quota_lim = tenant.quota_bytes;
    let res = tokio::task::spawn_blocking(move || ts.store_tenant_envelope(envelope, &t_uid, quota_lim, now))
        .await
        .unwrap_or_else(|e| Err(format!("join error: {e}")));

    match res {
        Ok(TenantStoreEnvelopeOutcome::Stored(stored)) => {
            state
                .domain
                .fanout_tenant_envelope(&hook.tenant_uid, &stored, None)
                .await;
            let _ = write_json_response(
                stream,
                202,
                "Accepted",
                &serde_json::json!({ "ok": true, "msg_id": stored.msg_id, "node_seq": stored.node_seq }),
            )
            .await;
        }
        Ok(TenantStoreEnvelopeOutcome::Duplicate { msg_id: existing, node_seq }) => {
            let _ = write_json_response(
                stream,
                202,
                "Accepted",
                &serde_json::json!({ "ok": true, "duplicate": true, "msg_id": existing, "node_seq": node_seq }),
            )
            .await;
        }
        Ok(TenantStoreEnvelopeOutcome::QuotaExceeded { .. } | TenantStoreEnvelopeOutcome::GuestPoolQuotaExceeded { .. }) => {
            let _ = write_json_response(
                stream,
                507,
                "Insufficient Storage",
                &serde_json::json!({ "ok": false, "error": "QUOTA_EXCEEDED" }),
            )
            .await;
        }
        Ok(_) => {
            let _ = write_json_response(
                stream,
                410,
                "Gone",
                &serde_json::json!({ "ok": false, "error": "REJECTED" }),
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
    body: Vec<u8>,
) -> Result<Vec<u8>, String> {
    read_http_body_with_limit(stream, headers, body, MAX_BODY_BYTES).await
}

async fn read_http_body_with_limit<R: AsyncRead + Unpin>(
    stream: &mut R,
    headers: &BTreeMap<String, String>,
    mut body: Vec<u8>,
    max_body_bytes: usize,
) -> Result<Vec<u8>, String> {
    let is_chunked = headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);

    if is_chunked {
        let decoded = timeout(HTTP_BODY_TIMEOUT, read_chunked_body(stream, body, max_body_bytes))
            .await
            .map_err(|_| "chunked body timeout".to_string())??;
        body = decoded;
    } else if let Some(cl_str) = headers.get("content-length") {
        let content_len = cl_str
            .parse::<usize>()
            .map_err(|_| "invalid content-length".to_string())?;
        if content_len > max_body_bytes {
            return Err(format!("HTTP body exceeds {max_body_bytes} byte limit"));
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
    } else if body.len() > max_body_bytes {
        return Err(format!("HTTP body exceeds {max_body_bytes} byte limit"));
    }

    Ok(body)
}

async fn read_chunked_body<R: AsyncRead + Unpin>(
    stream: &mut R,
    mut raw: Vec<u8>,
    max_body_bytes: usize,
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
            if raw.len() > max_body_bytes + 4096 {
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
        if decoded.len().saturating_add(chunk_size) > max_body_bytes {
            return Err(format!("chunked body exceeds {max_body_bytes} byte limit"));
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

        if &raw[cursor + chunk_size..cursor + chunk_size + 2] != b"\r\n" {
            return Err("invalid chunk terminator (expected CRLF)".to_string());
        }
        decoded.extend_from_slice(&raw[cursor..cursor + chunk_size]);
        raw.drain(..needed);
        cursor = 0;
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
