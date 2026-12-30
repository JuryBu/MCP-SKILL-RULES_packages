//! Native Codex local control proxy client (`src/transports/codex-proxy.mjs` parity).

use std::net::SocketAddr;
use std::time::Duration;

use bytes::Bytes;
use http::{header, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::rt::TokioIo;
use serde_json::Value;
use thiserror::Error;
use tokio::net::TcpStream;
use tokio::time::{timeout, Instant};
use url::Url;

const CONNECT_TIMEOUT_CAP: Duration = Duration::from_secs(5);

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

const CONTROL_PRE_SEND_REJECTION_CODES: &[&str] = &[
    "origin_not_allowed",
    "target_not_allowed",
    "invalid_delivery",
    "unsupported_visibility",
    "body_too_large",
    "json_required",
    "invalid_json",
    "unauthorized",
    "loopback_required",
];

const THREAD_READ_ERROR_CODES: &[&str] = &[
    "thread_read_not_allowed",
    "thread_read_busy",
    "read_deadline",
    "native_connection_unavailable",
    "native_read_unsupported",
    "native_read_unavailable",
    "thread_read_failed",
    "control_closing",
    "unauthorized",
    "invalid_thread_read_request",
];

#[derive(Debug, Error)]
pub enum CodexProxyError {
    #[error("thread_read_error (http={http_status}, code={code})")]
    ReadRejected {
        http_status: u16,
        code: &'static str,
    },
    #[error("invalid_config: {0}")]
    InvalidConfig(String),
    #[error("codex_proxy_unavailable: {0}")]
    ProxyUnavailable(String),
    #[error("control_rejection (http={http_status}, code={control_code})")]
    PreSendRejection {
        http_status: u16,
        control_code: String,
    },
    #[error("codex_control_http_error (http={0})")]
    HttpError(u16),
    #[error("codex_control_unconfirmed: {0}")]
    Unconfirmed(String),
}

impl CodexProxyError {
    fn from_read_error(status: u16, body: &Value) -> Self {
        let code = body.pointer("/error/code").and_then(Value::as_str);
        match THREAD_READ_ERROR_CODES.iter().copied().find(|name| Some(*name) == code) {
            Some(code) => Self::ReadRejected { http_status: status, code },
            None => Self::HttpError(status),
        }
    }
}

#[derive(Debug, Clone)]
pub struct CodexProxyClient {
    host: String,
    port: u16,
    base_origin: String,
    token: String,
    content_read_token: Option<String>,
    relay: Option<Value>,
    timeout: Duration,
}

async fn connect_loopback(host: &str, port: u16) -> std::io::Result<TcpStream> {
    if host == "127.0.0.1" {
        return TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).await;
    }
    // `localhost`: race IPv4 and IPv6 loopback simultaneously so an IPv4-only listener
    // connects immediately without waiting ~2s for a Windows ::1 SYN-retry RST, while
    // IPv6-only listeners remain reachable and refused ports fail in a single RTT/timeout.
    let v4 = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port)));
    let v6 = TcpStream::connect(SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)));
    tokio::pin!(v4);
    tokio::pin!(v6);
    tokio::select! {
        r4 = &mut v4 => match r4 {
            Ok(s) => Ok(s),
            Err(e4) => match v6.await {
                Ok(s) => Ok(s),
                Err(e6) => Err(std::io::Error::new(
                    e4.kind(),
                    format!("ipv4={e4}; ipv6={e6}"),
                )),
            },
        },
        r6 = &mut v6 => match r6 {
            Ok(s) => Ok(s),
            Err(e6) => match v4.await {
                Ok(s) => Ok(s),
                Err(e4) => Err(std::io::Error::new(
                    e4.kind(),
                    format!("ipv4={e4}; ipv6={e6}"),
                )),
            },
        },
    }
}

impl CodexProxyClient {
    pub fn new(
        base_url: &str,
        token: &str,
        content_read_token: Option<&str>,
        timeout_ms: u64,
    ) -> Result<Self, CodexProxyError> {
        let parsed = Url::parse(base_url)
            .map_err(|_| CodexProxyError::InvalidConfig("invalid Codex proxy URL".to_string()))?;
        let host = parsed.host_str().unwrap_or("");
        if parsed.scheme() != "http"
            || !matches!(host, "127.0.0.1" | "localhost")
            || parsed.port().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || !matches!(parsed.path(), "" | "/")
        {
            return Err(CodexProxyError::InvalidConfig(
                "Codex proxy must be loopback http://<127.0.0.1|localhost>:<port>".to_string(),
            ));
        }
        if token.trim().is_empty() || token.len() > 4096 {
            return Err(CodexProxyError::InvalidConfig("invalid token".to_string()));
        }
        let read_tok = match content_read_token {
            Some(rt) => {
                if rt.trim().is_empty() || rt.len() > 4096 || rt == token {
                    return Err(CodexProxyError::InvalidConfig(
                        "invalid or duplicate content_read_token".to_string(),
                    ));
                }
                Some(rt.to_string())
            }
            None => None,
        };
        let port = parsed.port().unwrap();
        Ok(Self {
            host: host.to_string(),
            port,
            base_origin: format!("http://{host}:{port}"),
            token: token.to_string(),
            content_read_token: read_tok,
            relay: None,
            timeout: Duration::from_millis(timeout_ms.clamp(50, 60_000)),
        })
    }

    pub fn timeout_ms(&self) -> u64 {
        self.timeout.as_millis() as u64
    }

    pub fn with_relay(mut self, relay: Option<Value>) -> Self {
        self.relay = relay.filter(|v| v.is_object());
        self
    }

    pub fn relay(&self) -> Option<&Value> {
        self.relay.as_ref()
    }

    pub fn base_origin(&self) -> &str {
        &self.base_origin
    }

    pub fn config_matches(&self, other: &Self) -> bool {
        self.base_origin == other.base_origin
            && self.token == other.token
            && self.content_read_token == other.content_read_token
            && self.relay == other.relay
            && self.timeout == other.timeout
    }

    pub async fn request_json(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        host_content: bool,
    ) -> Result<Value, CodexProxyError> {
        self.request_inner(method, path, body, host_content, false).await
    }

    pub(crate) async fn read_snapshot_summary(&self, body: &Value) -> Result<Value, CodexProxyError> {
        self.request_inner(Method::POST, "/v1/threads/snapshot", Some(body), true, true)
            .await
    }

    async fn request_inner(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        host_content: bool,
        native_summary: bool,
    ) -> Result<Value, CodexProxyError> {
        let cred = if host_content {
            self.content_read_token
                .as_deref()
                .ok_or_else(|| CodexProxyError::Unconfirmed("host_content_unavailable".to_string()))?
        } else {
            &self.token
        };
        if !path.starts_with('/') {
            return Err(CodexProxyError::InvalidConfig(
                "Codex proxy request path must start with '/'".to_string(),
            ));
        }

        let host_header = format!("{}:{}", self.host, self.port);
        let payload = match body {
            Some(v) => serde_json::to_vec(v)
                .map_err(|e| CodexProxyError::InvalidConfig(e.to_string()))?,
            None => Vec::new(),
        };
        let mut builder = Request::builder()
            .method(method.clone())
            .uri(path)
            .header(header::HOST, &host_header)
            .header(header::AUTHORIZATION, format!("Bearer {cred}"))
            .header(header::CONNECTION, "close");
        if native_summary {
            builder = builder.header("x-codex-snapshot-view", "native_summary");
        }
        if body.is_some() || method == Method::POST {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        let req = builder
            .body(Full::new(Bytes::from(payload)))
            .map_err(|e| CodexProxyError::InvalidConfig(e.to_string()))?;

        // Phase 1: TCP connect + HTTP/1.1 client state initialization (ZERO HTTP bytes sent yet).
        // Any failure or timeout here proves the request never reached Codex local control proxy,
        // so it is safe to classify as `ProxyUnavailable` and retry with shared target backoff.
        let deadline = Instant::now() + self.timeout;
        let connect_budget = self.timeout.min(CONNECT_TIMEOUT_CAP);
        let stream = timeout(connect_budget, connect_loopback(&self.host, self.port))
            .await
            .map_err(|_| CodexProxyError::ProxyUnavailable("connect timeout".to_string()))?
            .map_err(|e| CodexProxyError::ProxyUnavailable(format!("connect failed: {e}")))?;
        let _ = stream.set_nodelay(true);

        let remaining_after_connect = deadline.saturating_duration_since(Instant::now());
        if remaining_after_connect.is_zero() {
            return Err(CodexProxyError::ProxyUnavailable(
                "connect deadline exhausted".to_string(),
            ));
        }

        let (mut sender, conn) = timeout(
            remaining_after_connect,
            hyper::client::conn::http1::handshake(TokioIo::new(stream)),
        )
        .await
        .map_err(|_| CodexProxyError::ProxyUnavailable("handshake timeout".to_string()))?
        .map_err(|e| CodexProxyError::ProxyUnavailable(format!("handshake failed: {e}")))?;

        let _conn_guard = AbortOnDrop(tokio::spawn(async move {
            let _ = conn.await;
        }));

        // Phase 2: Send HTTP request and read response (strictly fail-closed: once sending starts,
        // any timeout, socket reset, oversized/malformed response MUST return `Unconfirmed` or
        // `HttpError` unless an explicit deterministic 4xx `PreSendRejection` payload is verified).
        let send_budget = deadline.saturating_duration_since(Instant::now());
        if send_budget.is_zero() {
            return Err(CodexProxyError::ProxyUnavailable(
                "deadline exhausted before send".to_string(),
            ));
        }
        let resp = timeout(send_budget, sender.send_request(req))
            .await
            .map_err(|_| CodexProxyError::Unconfirmed("timeout".to_string()))?
            .map_err(|e| CodexProxyError::Unconfirmed(e.to_string()))?;

        let status = resp.status().as_u16();
        let max_bytes = if host_content { 512 * 1024 } else { 2 * 1024 * 1024 };

        if !(200..300).contains(&status) {
            if host_content || (method == Method::POST
                && matches!(status, 400 | 401 | 403 | 413 | 415 | 422))
            {
                let mut resp_body = resp.into_body();
                let mut raw = Vec::new();
                loop {
                    let err_budget = deadline.saturating_duration_since(Instant::now());
                    if err_budget.is_zero() {
                        raw.clear();
                        break;
                    }
                    match timeout(err_budget, resp_body.frame()).await {
                        Ok(Some(Ok(frame))) => {
                            if let Some(chunk) = frame.data_ref() {
                                if raw.len().saturating_add(chunk.len()) > 4096 {
                                    raw.clear();
                                    break;
                                }
                                raw.extend_from_slice(chunk);
                            }
                        }
                        Ok(None) => break,
                        Ok(Some(Err(_))) | Err(_) => {
                            raw.clear();
                            break;
                        }
                    }
                }
                if let Ok(parsed) = serde_json::from_slice::<Value>(&raw) {
                    if host_content {
                        return Err(CodexProxyError::from_read_error(status, &parsed));
                    }
                    if parsed.get("ok") == Some(&Value::Bool(false)) {
                        if let Some(code) = parsed.pointer("/error/code").and_then(Value::as_str) {
                            if CONTROL_PRE_SEND_REJECTION_CODES.contains(&code) {
                                return Err(CodexProxyError::PreSendRejection {
                                    http_status: status,
                                    control_code: code.to_string(),
                                });
                            }
                        }
                    }
                }
            }
            return Err(CodexProxyError::HttpError(status));
        }

        let mut resp_body = resp.into_body();
        let mut raw = Vec::new();
        loop {
            let body_budget = deadline.saturating_duration_since(Instant::now());
            if body_budget.is_zero() {
                return Err(CodexProxyError::Unconfirmed("body timeout".to_string()));
            }
            let Some(frame_res) = timeout(body_budget, resp_body.frame())
                .await
                .map_err(|_| CodexProxyError::Unconfirmed("body timeout".to_string()))?
            else {
                break;
            };
            let frame = frame_res.map_err(|e| CodexProxyError::Unconfirmed(e.to_string()))?;
            if let Some(chunk) = frame.data_ref() {
                if raw.len().saturating_add(chunk.len()) > max_bytes {
                    return Err(CodexProxyError::Unconfirmed("codex_response_too_large".to_string()));
                }
                raw.extend_from_slice(chunk);
            }
        }
        let parsed: Value = serde_json::from_slice(&raw)
            .map_err(|err| CodexProxyError::Unconfirmed(err.to_string()))?;
        if host_content
            && (parsed.get("ok") == Some(&Value::Bool(false))
                || parsed.get("error").is_some_and(|error| !error.is_null()))
        {
            return Err(CodexProxyError::from_read_error(status, &parsed));
        }
        Ok(parsed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::service::service_fn;
    use hyper::{Response, StatusCode};
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn read_full_http_request(sock: &mut tokio::net::TcpStream) -> (String, Vec<u8>) {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            assert!(n > 0, "unexpected EOF before complete HTTP headers");
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            assert!(buf.len() <= 65_536, "HTTP headers too large in test");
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
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            assert!(n > 0, "unexpected EOF before complete HTTP body");
            buf.extend_from_slice(&tmp[..n]);
        }
        let body = buf[header_end..header_end + content_len].to_vec();
        (header_str, body)
    }

    #[tokio::test]
    async fn surfaces_control_pre_send_4xx_rejection_codes_deterministically() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let io = TokioIo::new(stream);
            let svc = service_fn(|req: Request<hyper::body::Incoming>| async move {
                assert_eq!(req.headers().get(header::AUTHORIZATION).unwrap(), "Bearer tok-1");
                assert_eq!(req.headers().get(header::CONNECTION).unwrap(), "close");
                assert_eq!(
                    req.headers().get(header::HOST).unwrap(),
                    &format!("127.0.0.1:{}", addr.port())
                );
                let _ = req.into_body().collect().await;
                let body = json!({ "ok": false, "error": { "code": "origin_not_allowed" } }).to_string();
                Ok::<_, hyper::Error>(
                    Response::builder()
                        .status(StatusCode::FORBIDDEN)
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Full::new(Bytes::from(body)))
                        .unwrap(),
                )
            });
            let _ = hyper::server::conn::http1::Builder::new().serve_connection(io, svc).await;
        });

        let client = CodexProxyClient::new(&format!("http://127.0.0.1:{}", addr.port()), "tok-1", None, 2000).unwrap();
        let err = client
            .request_json(Method::POST, "/v1/communication/deliveries", Some(&json!({})), false)
            .await
            .unwrap_err();
        assert!(matches!(
            err,
            CodexProxyError::PreSendRejection { http_status: 403, ref control_code } if control_code == "origin_not_allowed"
        ));
        server.await.expect("mock server task must not panic");
    }

    #[tokio::test]
    async fn connect_refused_returns_proxy_unavailable_even_under_short_timeout() {
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);

        let payload = json!({ "delivery_id": "d-refused" });

        // 1) Short timeout (300ms, shorter than Windows ~2s loopback RST retry): MUST be ProxyUnavailable
        let short_client =
            CodexProxyClient::new(&format!("http://127.0.0.1:{port}"), "tok-1", None, 300).unwrap();
        let short_err = short_client
            .request_json(Method::POST, "/v1/communication/deliveries", Some(&payload), false)
            .await
            .unwrap_err();
        assert!(
            matches!(short_err, CodexProxyError::ProxyUnavailable(_)),
            "short connect timeout must be ProxyUnavailable, got: {short_err:?}"
        );

        // 2) Normal timeout (4000ms, receives OS ECONNREFUSED): MUST be ProxyUnavailable
        let normal_client =
            CodexProxyClient::new(&format!("http://127.0.0.1:{port}"), "tok-1", None, 4_000).unwrap();
        let refused_err = normal_client
            .request_json(Method::POST, "/v1/communication/deliveries", Some(&payload), false)
            .await
            .unwrap_err();
        assert!(
            matches!(refused_err, CodexProxyError::ProxyUnavailable(_)),
            "OS connection refused must be ProxyUnavailable, got: {refused_err:?}"
        );

        // 3) `localhost` URL against closed port: MUST also be ProxyUnavailable cleanly
        let localhost_client =
            CodexProxyClient::new(&format!("http://localhost:{port}"), "tok-1", None, 350).unwrap();
        let lh_err = localhost_client
            .request_json(Method::POST, "/v1/communication/deliveries", Some(&payload), false)
            .await
            .unwrap_err();
        assert!(
            matches!(lh_err, CodexProxyError::ProxyUnavailable(_)),
            "localhost connect timeout/refused must be ProxyUnavailable, got: {lh_err:?}"
        );
    }

    #[tokio::test]
    async fn disconnect_after_request_received_returns_unconfirmed_fail_closed() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (headers, body) = read_full_http_request(&mut sock).await;
            assert!(headers.starts_with("POST /v1/communication/deliveries HTTP/1.1\r\n"));
            let parsed: Value = serde_json::from_slice(&body).expect("valid POST JSON body");
            assert_eq!(parsed["delivery_id"], "d-post-send-reset");
            // Abrupt disconnect AFTER receiving the complete POST request: MUST remain fail-closed!
            drop(sock);
        });

        let client =
            CodexProxyClient::new(&format!("http://127.0.0.1:{port}"), "tok-1", None, 3_000).unwrap();
        let err = client
            .request_json(
                Method::POST,
                "/v1/communication/deliveries",
                Some(&json!({ "delivery_id": "d-post-send-reset" })),
                false,
            )
            .await
            .unwrap_err();
        assert!(
            matches!(err, CodexProxyError::Unconfirmed(_)),
            "post-send disconnect MUST remain fail-closed Unconfirmed, got: {err:?}"
        );
        srv.await.expect("mock server task must not panic");
    }

    #[tokio::test]
    async fn http_503_body_timeout_oversize_4xx_fallback_and_localhost_ipv4_verified() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (release_stall_tx, release_stall_rx) = tokio::sync::oneshot::channel::<()>();
        let srv = tokio::spawn(async move {
            // 1) 503 Service Unavailable -> HttpError(503)
            let (mut sock1, _) = listener.accept().await.unwrap();
            let _ = read_full_http_request(&mut sock1).await;
            let _ = sock1
                .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await;
            drop(sock1);

            // 2) 200 OK headers sent, but body stalls until client observes body timeout -> Unconfirmed("body timeout")
            let (mut sock2, _) = listener.accept().await.unwrap();
            let _ = read_full_http_request(&mut sock2).await;
            let _ = sock2
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{\"ok\":")
                .await;
            let _ = release_stall_rx.await;
            drop(sock2);

            // 3) 403 error body > 4096 bytes -> falls back to HttpError(403), NOT PreSendRejection
            let (mut sock3, _) = listener.accept().await.unwrap();
            let _ = read_full_http_request(&mut sock3).await;
            let huge_pad = "x".repeat(5000);
            let huge_403 = format!(
                "{{\"ok\":false,\"error\":{{\"code\":\"origin_not_allowed\",\"pad\":\"{huge_pad}\"}}}}"
            );
            let reply_403 = format!(
                "HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{huge_403}",
                huge_403.len()
            );
            let _ = sock3.write_all(reply_403.as_bytes()).await;
            drop(sock3);

            // 4) 200 host_content response > 512 KiB -> Unconfirmed("codex_response_too_large")
            let (mut sock4, _) = listener.accept().await.unwrap();
            let _ = read_full_http_request(&mut sock4).await;
            let over_body = "a".repeat(513 * 1024);
            let reply_over = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{over_body}",
                over_body.len()
            );
            let _ = sock4.write_all(reply_over.as_bytes()).await;
            drop(sock4);

            // 5) `localhost` client connecting to IPv4-only listener succeeds immediately with Host: localhost:<port>
            let (mut sock5, _) = listener.accept().await.unwrap();
            let (headers, _) = read_full_http_request(&mut sock5).await;
            assert!(
                headers.to_ascii_lowercase().contains(&format!("host: localhost:{port}\r\n")),
                "expected localhost Host header, got: {headers}"
            );
            let ok_body = r#"{"ok":true}"#;
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ok_body}",
                ok_body.len()
            );
            let _ = sock5.write_all(reply.as_bytes()).await;
            drop(sock5);
        });

        let client =
            CodexProxyClient::new(&format!("http://127.0.0.1:{port}"), "tok-1", Some("read-tok-1"), 300)
                .unwrap();
        let err_503 = client
            .request_json(Method::POST, "/v1/communication/deliveries", Some(&json!({})), false)
            .await
            .unwrap_err();
        assert!(matches!(err_503, CodexProxyError::HttpError(503)));

        let err_stall = client
            .request_json(Method::POST, "/v1/communication/deliveries", Some(&json!({})), false)
            .await
            .unwrap_err();
        let _ = release_stall_tx.send(());
        assert!(
            matches!(err_stall, CodexProxyError::Unconfirmed(ref m) if m.contains("timeout")),
            "stalled 200 body must return Unconfirmed timeout, got: {err_stall:?}"
        );

        let err_403_big = client
            .request_json(Method::POST, "/v1/communication/deliveries", Some(&json!({})), false)
            .await
            .unwrap_err();
        assert!(
            matches!(err_403_big, CodexProxyError::HttpError(403)),
            "oversized 403 error body must fall back to HttpError(403), got: {err_403_big:?}"
        );

        let err_too_large = client
            .request_json(Method::POST, "/v1/threads/list", Some(&json!({})), true)
            .await
            .unwrap_err();
        assert!(
            matches!(err_too_large, CodexProxyError::Unconfirmed(ref m) if m == "codex_response_too_large"),
            "oversized host_content response must return codex_response_too_large, got: {err_too_large:?}"
        );

        let lh_client =
            CodexProxyClient::new(&format!("http://localhost:{port}"), "tok-1", None, 500).unwrap();
        let res = lh_client
            .request_json(Method::POST, "/v1/communication/deliveries", Some(&json!({})), false)
            .await
            .unwrap();
        assert_eq!(res["ok"], true);

        srv.await.expect("mock server task must not panic");
    }
}
