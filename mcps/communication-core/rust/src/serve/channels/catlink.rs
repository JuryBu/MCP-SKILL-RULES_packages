//! Native CatLink Bridge loopback owner-outbound client (`src/adapters/catlink-owner.mjs` parity).

use std::time::Duration;

use bytes::Bytes;
use chrono::{DateTime, SecondsFormat};
use http::{header, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tokio::net::TcpStream;
use tokio::time::{timeout, Instant};
use url::Url;

const RECEIPT_LIMIT: usize = 16_384;
const CONNECT_TIMEOUT_CAP: Duration = Duration::from_secs(5);

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Debug, Error)]
pub enum CatLinkError {
    #[error("invalid_config: {0}")]
    InvalidConfig(String),
    #[error("bridge_unavailable: {0}")]
    BridgeUnavailable(String),
    #[error("rejected (http={0})")]
    BridgeRejected(u16),
    #[error("unconfirmed: {0}")]
    Unconfirmed(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VerifiedCatLinkReceipt {
    pub provider: String,
    pub verified: bool,
    pub state_persisted: bool,
    pub message_id: String,
    pub delivery_id: String,
    pub receipt_id: String,
    pub route_key: String,
    pub persisted_at: String,
}

pub fn validate_catlink_token(token: &str) -> Result<&str, CatLinkError> {
    if token.len() < 24
        || token.len() > 1024
        || !token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '~' | '+' | '/' | '-' | '='))
    {
        return Err(CatLinkError::InvalidConfig("invalid CatLink bearer token".to_string()));
    }
    Ok(token)
}

pub fn safe_catlink_receipt(
    payload: &Value,
    route_key: &str,
    message_id: &str,
    delivery_id: &str,
) -> Option<VerifiedCatLinkReceipt> {
    if payload.get("status").and_then(Value::as_str) != Some("accepted") {
        return None;
    }
    if payload.get("message_id").and_then(Value::as_str) != Some(message_id)
        || payload.get("delivery_id").and_then(Value::as_str) != Some(delivery_id)
    {
        return None;
    }
    let receipt_id = payload.get("receipt_id").and_then(Value::as_str)?.trim();
    let persisted_raw = payload.get("persisted_at").and_then(Value::as_str)?;
    if receipt_id.is_empty()
        || receipt_id.len() > 256
        || route_key.is_empty()
        || route_key.len() > 256
        || receipt_id.chars().any(|c| (c as u32) <= 0x1F || (c as u32) == 0x7F)
    {
        return None;
    }
    let dt = DateTime::parse_from_rfc3339(persisted_raw).ok()?;
    Some(VerifiedCatLinkReceipt {
        provider: "catlink_owner".to_string(),
        verified: true,
        state_persisted: true,
        message_id: message_id.to_string(),
        delivery_id: delivery_id.to_string(),
        receipt_id: receipt_id.to_string(),
        route_key: route_key.to_string(),
        persisted_at: dt.to_utc().to_rfc3339_opts(SecondsFormat::Millis, true),
    })
}

#[derive(Debug, Clone)]
pub struct CatLinkClient {
    port: u16,
    bearer_token: String,
    route_key: String,
    timeout: Duration,
}

impl CatLinkClient {
    pub fn new(base_url: &str, bearer_token: &str, route_key: &str, timeout_ms: u64) -> Result<Self, CatLinkError> {
        let parsed = Url::parse(base_url)
            .map_err(|_| CatLinkError::InvalidConfig("invalid CatLink base_url".to_string()))?;
        if parsed.scheme() != "http"
            || parsed.host_str() != Some("127.0.0.1")
            || parsed.port().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || !matches!(parsed.path(), "" | "/")
        {
            return Err(CatLinkError::InvalidConfig(
                "CatLink bridge requires http://127.0.0.1:<port>".to_string(),
            ));
        }
        validate_catlink_token(bearer_token)?;
        if route_key.trim().is_empty() || route_key.len() > 256 {
            return Err(CatLinkError::InvalidConfig("invalid route_key".to_string()));
        }
        Ok(Self {
            port: parsed.port().unwrap(),
            bearer_token: bearer_token.to_string(),
            route_key: route_key.to_string(),
            timeout: Duration::from_millis(timeout_ms.clamp(200, 60_000)),
        })
    }

    pub fn route_key(&self) -> &str {
        &self.route_key
    }

    pub async fn probe_health(&self) -> bool {
        matches!(
            timeout(
                Duration::from_millis(2_000),
                tokio::net::TcpStream::connect(("127.0.0.1", self.port)),
            )
            .await,
            Ok(Ok(_))
        )
    }

    async fn call_bridge(
        &self,
        method: Method,
        pathname: &str,
        payload: Option<&Value>,
        req_timeout: Duration,
    ) -> Result<(u16, Option<Value>), CatLinkError> {
        let host_header = format!("127.0.0.1:{}", self.port);
        let body_bytes = match payload {
            Some(v) => serde_json::to_vec(v).map_err(|e| CatLinkError::InvalidConfig(e.to_string()))?,
            None => Vec::new(),
        };
        let mut builder = Request::builder()
            .method(method)
            .uri(pathname)
            .header(header::HOST, &host_header)
            .header(header::AUTHORIZATION, format!("Bearer {}", self.bearer_token))
            .header(header::ACCEPT, "application/json")
            .header(header::CONNECTION, "close");
        if payload.is_some() {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        let req = builder
            .body(Full::new(Bytes::from(body_bytes)))
            .map_err(|e| CatLinkError::InvalidConfig(e.to_string()))?;

        // Phase 1: TCP connect + HTTP/1.1 client state initialization (ZERO HTTP bytes sent yet).
        // Any failure or timeout here proves the request never reached CatLink Bridge,
        // so it is safe to classify as `BridgeUnavailable` and retry with backoff.
        let deadline = Instant::now() + req_timeout;
        let connect_budget = req_timeout.min(CONNECT_TIMEOUT_CAP);
        let stream = timeout(connect_budget, TcpStream::connect(("127.0.0.1", self.port)))
            .await
            .map_err(|_| CatLinkError::BridgeUnavailable("connect timeout".to_string()))?
            .map_err(|e| CatLinkError::BridgeUnavailable(format!("connect failed: {e}")))?;
        let _ = stream.set_nodelay(true);

        let remaining_after_connect = deadline.saturating_duration_since(Instant::now());
        if remaining_after_connect.is_zero() {
            return Err(CatLinkError::BridgeUnavailable(
                "connect deadline exhausted".to_string(),
            ));
        }

        let (mut sender, conn) = timeout(
            remaining_after_connect,
            hyper::client::conn::http1::handshake(TokioIo::new(stream)),
        )
        .await
        .map_err(|_| CatLinkError::BridgeUnavailable("handshake timeout".to_string()))?
        .map_err(|e| CatLinkError::BridgeUnavailable(format!("handshake failed: {e}")))?;

        let _conn_guard = AbortOnDrop(tokio::spawn(async move {
            let _ = conn.await;
        }));

        // Phase 2: Send HTTP request and read response (fail-closed: once sending starts,
        // any timeout or socket reset MUST return `Unconfirmed` and reconcile via GET, never blind retry).
        let send_budget = deadline.saturating_duration_since(Instant::now());
        if send_budget.is_zero() {
            return Err(CatLinkError::BridgeUnavailable(
                "deadline exhausted before send".to_string(),
            ));
        }
        let resp = timeout(send_budget, sender.send_request(req))
            .await
            .map_err(|_| CatLinkError::Unconfirmed("timeout".to_string()))?
            .map_err(|e| CatLinkError::Unconfirmed(e.to_string()))?;
        let status = resp.status().as_u16();
        if status != 200 {
            return Ok((status, None));
        }
        let mut body = resp.into_body();
        let mut raw = Vec::new();
        loop {
            let body_budget = deadline.saturating_duration_since(Instant::now());
            if body_budget.is_zero() {
                return Err(CatLinkError::Unconfirmed("body timeout".to_string()));
            }
            let Some(frame_res) = timeout(body_budget, body.frame())
                .await
                .map_err(|_| CatLinkError::Unconfirmed("body timeout".to_string()))?
            else {
                break;
            };
            let frame = frame_res.map_err(|e| CatLinkError::Unconfirmed(e.to_string()))?;
            if let Some(chunk) = frame.data_ref() {
                if raw.len().saturating_add(chunk.len()) > RECEIPT_LIMIT {
                    return Ok((status, None));
                }
                raw.extend_from_slice(chunk);
            }
        }
        let parsed = serde_json::from_slice(&raw).ok();
        Ok((status, parsed))
    }

    pub async fn deliver_outbound(
        &self,
        message_id: &str,
        delivery_id: &str,
        payload: &Value,
    ) -> Result<VerifiedCatLinkReceipt, CatLinkError> {
        let (status, body) = self
            .call_bridge(Method::POST, "/internal/owner-outbound", Some(payload), self.timeout)
            .await?;
        if matches!(status, 400 | 401 | 422) {
            return Err(CatLinkError::BridgeRejected(status));
        }
        if status != 200 {
            return Err(CatLinkError::Unconfirmed(format!("http={status}")));
        }
        let parsed = body.ok_or_else(|| CatLinkError::Unconfirmed("empty body".to_string()))?;
        safe_catlink_receipt(&parsed, &self.route_key, message_id, delivery_id)
            .ok_or_else(|| CatLinkError::Unconfirmed("catlink_receipt_unconfirmed".to_string()))
    }

    pub async fn query_outbound(
        &self,
        message_id: &str,
        delivery_id: &str,
    ) -> Result<VerifiedCatLinkReceipt, CatLinkError> {
        let encoded_id = encode_path_segment(delivery_id);
        let path = format!("/internal/owner-outbound/{encoded_id}");
        let query_timeout = self.timeout.min(Duration::from_secs(5));
        let (status, body) = self
            .call_bridge(Method::GET, &path, None, query_timeout)
            .await?;
        if status != 200 {
            return Err(CatLinkError::Unconfirmed(format!("query http={status}")));
        }
        let parsed = body.ok_or_else(|| CatLinkError::Unconfirmed("empty body".to_string()))?;
        safe_catlink_receipt(&parsed, &self.route_key, message_id, delivery_id)
            .ok_or_else(|| CatLinkError::Unconfirmed("catlink_receipt_unconfirmed".to_string()))
    }
}

fn encode_path_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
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

    #[test]
    fn validates_catlink_token_and_receipt_strictly() {
        assert!(validate_catlink_token("short").is_err());
        assert!(validate_catlink_token("a".repeat(32).as_str()).is_ok());

        let valid = json!({
            "status": "accepted",
            "message_id": "m-1",
            "delivery_id": "d-1",
            "receipt_id": "rcpt-99",
            "persisted_at": "2026-12-08T12:00:00.123Z"
        });
        let r = safe_catlink_receipt(&valid, "owner-private", "m-1", "d-1").unwrap();
        assert_eq!(r.receipt_id, "rcpt-99");
        assert!(safe_catlink_receipt(&valid, "owner-private", "m-wrong", "d-1").is_none());
    }

    #[tokio::test]
    async fn connect_refused_returns_bridge_unavailable_even_under_short_timeout() {
        // Reserve an ephemeral port and immediately drop it so nothing is listening.
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);

        let token = "tok-catlink-unit-test-0123456789abcdef";
        let payload = json!({ "message_id": "m-1", "delivery_id": "d-1", "text": "hi" });

        // 1) Short timeout (300ms, shorter than Windows ~2s loopback RST retry): MUST still be BridgeUnavailable
        let short_client =
            CatLinkClient::new(&format!("http://127.0.0.1:{port}"), token, "owner-private", 300)
                .unwrap();
        let short_err = short_client
            .deliver_outbound("m-1", "d-1", &payload)
            .await
            .unwrap_err();
        assert!(
            matches!(short_err, CatLinkError::BridgeUnavailable(_)),
            "short connect timeout must be BridgeUnavailable, got: {short_err:?}"
        );

        // 2) Normal timeout (4000ms, receives OS ECONNREFUSED): MUST be BridgeUnavailable
        let normal_client =
            CatLinkClient::new(&format!("http://127.0.0.1:{port}"), token, "owner-private", 4_000)
                .unwrap();
        let refused_err = normal_client
            .deliver_outbound("m-1", "d-1", &payload)
            .await
            .unwrap_err();
        assert!(
            matches!(refused_err, CatLinkError::BridgeUnavailable(_)),
            "OS connection refused must be BridgeUnavailable, got: {refused_err:?}"
        );
    }

    #[tokio::test]
    async fn disconnect_after_request_received_returns_unconfirmed_fail_closed() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (headers, body) = read_full_http_request(&mut sock).await;
            assert!(headers.starts_with("POST /internal/owner-outbound HTTP/1.1\r\n"));
            let parsed: Value = serde_json::from_slice(&body).expect("valid POST JSON body");
            assert_eq!(parsed["delivery_id"], "d-2");
            // Simulate abrupt bridge crash/reset AFTER receiving the full POST request: no HTTP reply!
            drop(sock);
        });

        let token = "tok-catlink-unit-test-0123456789abcdef";
        let client =
            CatLinkClient::new(&format!("http://127.0.0.1:{port}"), token, "owner-private", 3_000)
                .unwrap();
        let err = client
            .deliver_outbound(
                "m-2",
                "d-2",
                &json!({ "message_id": "m-2", "delivery_id": "d-2", "text": "hello" }),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(err, CatLinkError::Unconfirmed(_)),
            "post-send disconnect MUST remain fail-closed Unconfirmed, got: {err:?}"
        );
        srv.await.expect("mock server task must not panic");
    }

    #[tokio::test]
    async fn http_status_mapping_and_headers_verified() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let token = "tok-catlink-unit-test-0123456789abcdef";
        let token_srv = token.to_string();

        let srv = tokio::spawn(async move {
            for idx in 0..6 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let (headers, body) = read_full_http_request(&mut sock).await;
                let hdr_low = headers.to_ascii_lowercase();
                assert!(hdr_low.contains(&format!("host: 127.0.0.1:{port}\r\n")));
                assert!(hdr_low.contains(&format!(
                    "authorization: bearer {}\r\n",
                    token_srv.to_ascii_lowercase()
                )));
                assert!(hdr_low.contains("connection: close\r\n"));

                if idx < 5 {
                    assert!(headers.starts_with("POST /internal/owner-outbound HTTP/1.1\r\n"));
                    assert!(hdr_low.contains("content-type: application/json\r\n"));
                    assert!(hdr_low.contains(&format!("content-length: {}\r\n", body.len())));
                    let parsed: Value = serde_json::from_slice(&body).expect("valid POST JSON body");
                    assert!(parsed.get("text").is_some(), "POST body must carry text field");
                } else {
                    assert!(
                        headers.starts_with("GET /internal/owner-outbound/d-ok%2F1 HTTP/1.1\r\n"),
                        "unexpected GET request line: {headers}"
                    );
                    assert!(!hdr_low.contains("content-type:"), "GET must not send content-type");
                    assert!(!hdr_low.contains("content-length:"), "GET must not send content-length");
                    assert!(body.is_empty());
                }

                let resp = match idx {
                    0 => "HTTP/1.1 400 Bad Request\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".to_string(),
                    1 => "HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".to_string(),
                    2 => "HTTP/1.1 422 Unprocessable Entity\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".to_string(),
                    3 => "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".to_string(),
                    4 => {
                        let body = json!({
                            "status": "accepted",
                            "message_id": "m-ok",
                            "delivery_id": "d-ok/1",
                            "receipt_id": "rcpt_ok_1",
                            "persisted_at": "2026-12-12T00:10:00.000Z"
                        })
                        .to_string();
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        )
                    }
                    _ => {
                        let body = json!({
                            "status": "accepted",
                            "message_id": "m-ok",
                            "delivery_id": "d-ok/1",
                            "receipt_id": "rcpt_ok_1",
                            "persisted_at": "2026-12-12T00:10:00.000Z"
                        })
                        .to_string();
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        )
                    }
                };
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let client =
            CatLinkClient::new(&format!("http://127.0.0.1:{port}"), token, "owner-private", 3_000)
                .unwrap();

        let err_400 = client
            .deliver_outbound("m-400", "d-400", &json!({ "text": "x" }))
            .await
            .unwrap_err();
        assert!(matches!(err_400, CatLinkError::BridgeRejected(400)));

        let err_401 = client
            .deliver_outbound("m-401", "d-401", &json!({ "text": "x" }))
            .await
            .unwrap_err();
        assert!(matches!(err_401, CatLinkError::BridgeRejected(401)));

        let err_422 = client
            .deliver_outbound("m-422", "d-422", &json!({ "text": "x" }))
            .await
            .unwrap_err();
        assert!(matches!(err_422, CatLinkError::BridgeRejected(422)));

        let err_503 = client
            .deliver_outbound("m-503", "d-503", &json!({ "text": "x" }))
            .await
            .unwrap_err();
        assert!(matches!(err_503, CatLinkError::Unconfirmed(_)));

        let ok = client
            .deliver_outbound("m-ok", "d-ok/1", &json!({ "text": "ok" }))
            .await
            .unwrap();
        assert_eq!(ok.receipt_id, "rcpt_ok_1");

        let queried = client.query_outbound("m-ok", "d-ok/1").await.unwrap();
        assert_eq!(queried.receipt_id, "rcpt_ok_1");

        srv.await.expect("mock server task must not panic");
    }
}
