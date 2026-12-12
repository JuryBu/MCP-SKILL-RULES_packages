//! Native OneBot v11 HTTP client (`http://127.0.0.1:3010` loopback direct)
//! Permanently replaces the external 80 MB Node `napcat-runtime` subprocess in Phase 2 `comm-core serve`.

use std::net::SocketAddr;
use std::time::Duration;

use bytes::Bytes;
use http::{header, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use thiserror::Error;
use tokio::net::TcpStream;
use tokio::time::{timeout, Instant};
use url::Url;

const MAX_ONEBOT_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const CONNECT_TIMEOUT_CAP: Duration = Duration::from_secs(5);

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[derive(Debug, Error)]
pub enum OneBotError {
    #[error("invalid_config: {0}")]
    InvalidConfig(String),
    /// Physically guaranteed ZERO HTTP bytes were sent (TCP connect/HTTP1 handshake failed or timed out).
    #[error("onebot_unavailable: {0}")]
    Unavailable(String),
    #[error("transport_failed: {0}")]
    Transport(String),
    #[error("api_error (retcode={retcode}): {message}")]
    ApiError { retcode: i64, message: String },
    #[error("invalid_response: {0}")]
    InvalidResponse(String),
}

#[derive(Debug, Clone)]
pub struct OneBotClient {
    host: String,
    port: u16,
    access_token: String,
    timeout: Duration,
}

async fn connect_loopback(host: &str, port: u16) -> std::io::Result<TcpStream> {
    if host == "127.0.0.1" {
        return TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).await;
    }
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

impl OneBotClient {
    pub fn new(base_url: &str, access_token: &str, timeout_ms: u64) -> Result<Self, OneBotError> {
        let parsed = Url::parse(base_url)
            .map_err(|_| OneBotError::InvalidConfig("invalid OneBot base_url".to_string()))?;
        let host = parsed.host_str().unwrap_or("");
        if parsed.scheme() != "http"
            || !matches!(host, "127.0.0.1" | "localhost")
            || parsed.port().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err(OneBotError::InvalidConfig(
                "OneBot base_url must be loopback http://<127.0.0.1|localhost>:<port>".to_string(),
            ));
        }
        Ok(Self {
            host: host.to_string(),
            port: parsed.port().unwrap(),
            access_token: access_token.to_string(),
            timeout: Duration::from_millis(timeout_ms.clamp(200, 60_000)),
        })
    }

    pub async fn call_action(&self, action: &str, params: Value) -> Result<Value, OneBotError> {
        if action.is_empty()
            || !action
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_')
        {
            return Err(OneBotError::InvalidConfig("invalid OneBot action name".to_string()));
        }
        let path = format!("/{action}");
        let host_header = format!("{}:{}", self.host, self.port);
        let body_bytes = serde_json::to_vec(&params)
            .map_err(|e| OneBotError::InvalidConfig(e.to_string()))?;

        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(&path)
            .header(header::HOST, &host_header)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT, "application/json")
            .header(header::CONNECTION, "close");

        if !self.access_token.is_empty() {
            builder = builder.header(
                header::AUTHORIZATION,
                format!("Bearer {}", self.access_token),
            );
        }

        let req = builder
            .body(Full::new(Bytes::from(body_bytes)))
            .map_err(|e| OneBotError::InvalidConfig(e.to_string()))?;

        // Phase 1: TCP connect + HTTP/1.1 client state initialization (ZERO HTTP bytes sent yet).
        // Any failure or timeout here proves the OneBot action never left the process, so callers
        // with zero prior side effects may safely classify as `Unavailable` and retry with backoff.
        let deadline = Instant::now() + self.timeout;
        let connect_budget = self.timeout.min(CONNECT_TIMEOUT_CAP);
        let stream = timeout(connect_budget, connect_loopback(&self.host, self.port))
            .await
            .map_err(|_| OneBotError::Unavailable("OneBot connect timeout".to_string()))?
            .map_err(|e| OneBotError::Unavailable(format!("OneBot connect failed: {e}")))?;
        let _ = stream.set_nodelay(true);

        let remaining_after_connect = deadline.saturating_duration_since(Instant::now());
        if remaining_after_connect.is_zero() {
            return Err(OneBotError::Unavailable(
                "OneBot connect deadline exhausted".to_string(),
            ));
        }

        let (mut sender, conn) = timeout(
            remaining_after_connect,
            hyper::client::conn::http1::handshake(TokioIo::new(stream)),
        )
        .await
        .map_err(|_| OneBotError::Unavailable("OneBot handshake timeout".to_string()))?
        .map_err(|e| OneBotError::Unavailable(format!("OneBot handshake failed: {e}")))?;

        let _conn_guard = AbortOnDrop(tokio::spawn(async move {
            let _ = conn.await;
        }));

        // Phase 2: Send HTTP request and read response under shared total `deadline` (fail-closed!).
        let send_budget = deadline.saturating_duration_since(Instant::now());
        if send_budget.is_zero() {
            return Err(OneBotError::Unavailable(
                "OneBot deadline exhausted before send".to_string(),
            ));
        }
        let resp = timeout(send_budget, sender.send_request(req))
            .await
            .map_err(|_| OneBotError::Transport("OneBot request timed out".to_string()))?
            .map_err(|e| OneBotError::Transport(e.to_string()))?;

        if !resp.status().is_success() {
            return Err(OneBotError::Transport(format!(
                "OneBot HTTP status {}",
                resp.status().as_u16()
            )));
        }

        let mut body = resp.into_body();
        let mut raw = Vec::new();
        loop {
            let body_budget = deadline.saturating_duration_since(Instant::now());
            if body_budget.is_zero() {
                return Err(OneBotError::Transport("OneBot body timed out".to_string()));
            }
            let Some(frame_res) = timeout(body_budget, body.frame())
                .await
                .map_err(|_| OneBotError::Transport("OneBot body timed out".to_string()))?
            else {
                break;
            };
            let frame = frame_res.map_err(|e| OneBotError::Transport(e.to_string()))?;
            if let Some(chunk) = frame.data_ref() {
                if raw.len().saturating_add(chunk.len()) > MAX_ONEBOT_RESPONSE_BYTES {
                    return Err(OneBotError::InvalidResponse("response exceeds 4 MiB".to_string()));
                }
                raw.extend_from_slice(chunk);
            }
        }

        let payload: Value = serde_json::from_slice(&raw)
            .map_err(|e| OneBotError::InvalidResponse(e.to_string()))?;
        let retcode = payload
            .get("retcode")
            .and_then(Value::as_i64)
            .ok_or_else(|| OneBotError::InvalidResponse("missing retcode".to_string()))?;
        let status = payload.get("status").and_then(Value::as_str).unwrap_or("");
        if retcode != 0 || status == "failed" {
            let msg = payload
                .get("message")
                .or_else(|| payload.get("wording"))
                .and_then(Value::as_str)
                .unwrap_or("onebot error")
                .to_string();
            return Err(OneBotError::ApiError { retcode, message: msg });
        }
        Ok(payload.get("data").cloned().unwrap_or(Value::Null))
    }

    pub async fn get_login_info(&self) -> Result<Value, OneBotError> {
        self.call_action("get_login_info", json!({})).await
    }

    pub async fn send_private_msg(&self, user_id: &str, message: &str) -> Result<Value, OneBotError> {
        self.call_action(
            "send_private_msg",
            json!({ "user_id": user_id, "message": message }),
        )
        .await
    }

    pub async fn send_group_msg(&self, group_id: &str, message: &str) -> Result<Value, OneBotError> {
        self.call_action(
            "send_group_msg",
            json!({ "group_id": group_id, "message": message }),
        )
        .await
    }

    pub async fn get_group_msg_history(
        &self,
        group_id: &str,
        message_seq: Option<i64>,
        count: u32,
    ) -> Result<Value, OneBotError> {
        let mut params = json!({
            "group_id": group_id,
            "count": count.clamp(1, 50),
        });
        if let Some(seq) = message_seq {
            params["message_seq"] = json!(seq);
        }
        self.call_action("get_group_msg_history", params).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::service::service_fn;
    use hyper::{Response, StatusCode};
    use hyper_util::rt::TokioIo;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn rejects_non_loopback_and_calls_mock_onebot_server() {
        assert!(OneBotClient::new("http://example.com:3010", "tok", 2000).is_err());
        assert!(OneBotClient::new("https://127.0.0.1:3010", "tok", 2000).is_err());

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let io = TokioIo::new(stream);
            let svc = service_fn(|req: Request<hyper::body::Incoming>| async move {
                let auth = req
                    .headers()
                    .get(header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let path = req.uri().path().to_string();
                let _ = req.into_body().collect().await;
                if auth != "Bearer secret-onebot" {
                    return Ok::<_, hyper::Error>(
                        Response::builder()
                            .status(StatusCode::UNAUTHORIZED)
                            .body(Full::new(Bytes::from("{}")))
                            .unwrap(),
                    );
                }
                let body = json!({
                    "status": "ok",
                    "retcode": 0,
                    "data": { "message_id": 98765, "action": path }
                })
                .to_string();
                Ok::<_, hyper::Error>(
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Full::new(Bytes::from(body)))
                        .unwrap(),
                )
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(io, svc)
                .await;
        });

        let client = OneBotClient::new(&format!("http://127.0.0.1:{}", addr.port()), "secret-onebot", 3000).unwrap();
        let data = client.send_group_msg("10001", "hello").await.unwrap();
        assert_eq!(data["message_id"], 98765);
        assert_eq!(data["action"], "/send_group_msg");
        let _ = server.await;
    }

    #[tokio::test]
    async fn connect_refused_returns_unavailable_while_post_send_disconnect_stays_transport() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // 1) Closed loopback port -> Unavailable (both under short timeout and OS ECONNREFUSED)
        let probe = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = probe.local_addr().unwrap().port();
        drop(probe);

        let short_client =
            OneBotClient::new(&format!("http://127.0.0.1:{closed_port}"), "tok", 300).unwrap();
        let short_err = short_client.send_private_msg("10001", "hi").await.unwrap_err();
        assert!(
            matches!(short_err, OneBotError::Unavailable(_)),
            "short connect timeout must be Unavailable, got: {short_err:?}"
        );

        let normal_client =
            OneBotClient::new(&format!("http://127.0.0.1:{closed_port}"), "tok", 4_000).unwrap();
        let refused_err = normal_client.send_group_msg("10001", "hi").await.unwrap_err();
        assert!(
            matches!(refused_err, OneBotError::Unavailable(_)),
            "OS ECONNREFUSED must be Unavailable, got: {refused_err:?}"
        );

        // 2) Post-send disconnect & partial body timeout MUST remain fail-closed Transport!
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let live_port = listener.local_addr().unwrap().port();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let srv = tokio::spawn(async move {
            // Connection 1: read full POST request then abruptly drop
            let (mut s1, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = s1.read(&mut buf).await.unwrap();
            assert!(n > 0);
            drop(s1);

            // Connection 2: send 200 OK headers then stall body past shared deadline
            let (mut s2, _) = listener.accept().await.unwrap();
            let _ = s2.read(&mut buf).await.unwrap();
            let _ = s2
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{\"retcode\":")
                .await;
            let _ = release_rx.await;
            drop(s2);
        });

        let live_client =
            OneBotClient::new(&format!("http://127.0.0.1:{live_port}"), "tok", 300).unwrap();
        let drop_err = live_client.send_group_msg("10001", "post-drop").await.unwrap_err();
        assert!(
            matches!(drop_err, OneBotError::Transport(_)),
            "post-send disconnect must remain Transport, got: {drop_err:?}"
        );

        let stall_err = live_client.send_group_msg("10001", "body-stall").await.unwrap_err();
        let _ = release_tx.send(());
        assert!(
            matches!(stall_err, OneBotError::Transport(ref m) if m.contains("timed out")),
            "stalled body must remain Transport timeout, got: {stall_err:?}"
        );

        srv.await.expect("mock OneBot server task must not panic");
    }
}
