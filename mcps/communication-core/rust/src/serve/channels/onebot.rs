//! Native OneBot v11 HTTP client (`http://127.0.0.1:3010` loopback direct)
//! Permanently replaces the external 80 MB Node `napcat-runtime` subprocess in Phase 2 `comm-core serve`.

use std::time::Duration;

use bytes::Bytes;
use http::{header, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use serde_json::{json, Value};
use thiserror::Error;
use tokio::time::timeout;
use url::Url;

const MAX_ONEBOT_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum OneBotError {
    #[error("invalid_config: {0}")]
    InvalidConfig(String),
    #[error("transport_failed: {0}")]
    Transport(String),
    #[error("api_error (retcode={retcode}): {message}")]
    ApiError { retcode: i64, message: String },
    #[error("invalid_response: {0}")]
    InvalidResponse(String),
}

#[derive(Debug, Clone)]
pub struct OneBotClient {
    base_origin: String,
    access_token: String,
    timeout: Duration,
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
        let origin = format!("http://{}:{}", host, parsed.port().unwrap());
        Ok(Self {
            base_origin: origin,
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
        let uri = format!("{}/{}", self.base_origin, action);
        let body_bytes = serde_json::to_vec(&params)
            .map_err(|e| OneBotError::InvalidConfig(e.to_string()))?;

        let mut builder = Request::builder()
            .method(Method::POST)
            .uri(&uri)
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
            .map_err(|e| OneBotError::Transport(e.to_string()))?;

        let client: Client<_, Full<Bytes>> = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(0)
            .retry_canceled_requests(false)
            .build_http();

        let resp = timeout(self.timeout, client.request(req))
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
        while let Some(frame_res) = timeout(self.timeout, body.frame())
            .await
            .map_err(|_| OneBotError::Transport("OneBot body timed out".to_string()))?
        {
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
}
