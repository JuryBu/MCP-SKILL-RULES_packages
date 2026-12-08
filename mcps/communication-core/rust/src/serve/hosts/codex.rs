//! Native Codex local control proxy client (`src/transports/codex-proxy.mjs` parity).

use std::time::Duration;

use bytes::Bytes;
use http::{header, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use serde_json::Value;
use thiserror::Error;
use tokio::time::timeout;
use url::Url;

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

#[derive(Debug, Error)]
pub enum CodexProxyError {
    #[error("invalid_config: {0}")]
    InvalidConfig(String),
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

#[derive(Debug, Clone)]
pub struct CodexProxyClient {
    base_origin: String,
    token: String,
    content_read_token: Option<String>,
    relay: Option<Value>,
    timeout: Duration,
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
        Ok(Self {
            base_origin: format!("http://{}:{}", host, parsed.port().unwrap()),
            token: token.to_string(),
            content_read_token: read_tok,
            relay: None,
            timeout: Duration::from_millis(timeout_ms.clamp(50, 30_000)),
        })
    }

    pub fn with_relay(mut self, relay: Option<Value>) -> Self {
        self.relay = relay.filter(|v| v.is_object());
        self
    }

    pub fn relay(&self) -> Option<&Value> {
        self.relay.as_ref()
    }

    pub async fn request_json(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        host_content: bool,
    ) -> Result<Value, CodexProxyError> {
        let cred = if host_content {
            self.content_read_token
                .as_deref()
                .ok_or_else(|| CodexProxyError::Unconfirmed("host_content_unavailable".to_string()))?
        } else {
            &self.token
        };

        let uri = format!("{}{}", self.base_origin, path);
        let payload = match body {
            Some(v) => serde_json::to_vec(v)
                .map_err(|e| CodexProxyError::Unconfirmed(e.to_string()))?,
            None => Vec::new(),
        };
        let req = Request::builder()
            .method(method.clone())
            .uri(&uri)
            .header(header::AUTHORIZATION, format!("Bearer {cred}"))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONNECTION, "close")
            .body(Full::new(Bytes::from(payload)))
            .map_err(|e| CodexProxyError::Unconfirmed(e.to_string()))?;

        let client: Client<_, Full<Bytes>> = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(0)
            .retry_canceled_requests(false)
            .build_http();

        let resp = timeout(self.timeout, client.request(req))
            .await
            .map_err(|_| CodexProxyError::Unconfirmed("timeout".to_string()))?
            .map_err(|e| CodexProxyError::Unconfirmed(e.to_string()))?;

        let status = resp.status().as_u16();
        let max_bytes = if host_content { 512 * 1024 } else { 2 * 1024 * 1024 };

        if !(200..300).contains(&status) {
            if !host_content
                && method == Method::POST
                && matches!(status, 400 | 401 | 403 | 413 | 415 | 422)
            {
                let mut resp_body = resp.into_body();
                let mut raw = Vec::new();
                while let Some(Ok(frame)) = timeout(self.timeout, resp_body.frame()).await.ok().flatten() {
                    if let Some(chunk) = frame.data_ref() {
                        if raw.len().saturating_add(chunk.len()) > 4096 {
                            raw.clear();
                            break;
                        }
                        raw.extend_from_slice(chunk);
                    }
                }
                if let Ok(parsed) = serde_json::from_slice::<Value>(&raw) {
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
        while let Some(frame_res) = timeout(self.timeout, resp_body.frame())
            .await
            .map_err(|_| CodexProxyError::Unconfirmed("body timeout".to_string()))?
        {
            let frame = frame_res.map_err(|e| CodexProxyError::Unconfirmed(e.to_string()))?;
            if let Some(chunk) = frame.data_ref() {
                if raw.len().saturating_add(chunk.len()) > max_bytes {
                    return Err(CodexProxyError::Unconfirmed("codex_response_too_large".to_string()));
                }
                raw.extend_from_slice(chunk);
            }
        }
        serde_json::from_slice(&raw).map_err(|e| CodexProxyError::Unconfirmed(e.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::service::service_fn;
    use hyper::{Response, StatusCode};
    use hyper_util::rt::TokioIo;
    use serde_json::json;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn surfaces_control_pre_send_4xx_rejection_codes_deterministically() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let io = TokioIo::new(stream);
            let svc = service_fn(|req: Request<hyper::body::Incoming>| async move {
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
        let _ = server.await;
    }
}
