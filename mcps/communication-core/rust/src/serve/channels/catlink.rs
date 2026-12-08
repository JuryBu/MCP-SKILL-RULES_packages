//! Native CatLink Bridge loopback owner-outbound client (`src/adapters/catlink-owner.mjs` parity).

use std::time::Duration;

use bytes::Bytes;
use chrono::{DateTime, SecondsFormat};
use http::{header, Method, Request};
use http_body_util::{BodyExt, Full};
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tokio::time::timeout;
use url::Url;

const RECEIPT_LIMIT: usize = 16_384;

#[derive(Debug, Error)]
pub enum CatLinkError {
    #[error("invalid_config: {0}")]
    InvalidConfig(String),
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
        let uri = format!("http://127.0.0.1:{}{}", self.port, pathname);
        let body_bytes = match payload {
            Some(v) => serde_json::to_vec(v).map_err(|e| CatLinkError::Unconfirmed(e.to_string()))?,
            None => Vec::new(),
        };
        let mut builder = Request::builder()
            .method(method)
            .uri(&uri)
            .header(header::AUTHORIZATION, format!("Bearer {}", self.bearer_token))
            .header(header::ACCEPT, "application/json")
            .header(header::CONNECTION, "close");
        if payload.is_some() {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        let req = builder
            .body(Full::new(Bytes::from(body_bytes)))
            .map_err(|e| CatLinkError::Unconfirmed(e.to_string()))?;

        let client: Client<_, Full<Bytes>> = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(0)
            .retry_canceled_requests(false)
            .build_http();

        let resp = timeout(req_timeout, client.request(req))
            .await
            .map_err(|_| CatLinkError::Unconfirmed("timeout".to_string()))?
            .map_err(|e| CatLinkError::Unconfirmed(e.to_string()))?;
        let status = resp.status().as_u16();
        if status != 200 {
            return Ok((status, None));
        }
        let mut body = resp.into_body();
        let mut raw = Vec::new();
        while let Some(frame_res) = timeout(req_timeout, body.frame())
            .await
            .map_err(|_| CatLinkError::Unconfirmed("body timeout".to_string()))?
        {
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
}
