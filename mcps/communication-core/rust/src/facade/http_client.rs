use bytes::Bytes;
use http::{header, HeaderValue, Method, Request, Response, StatusCode, Uri};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::Client;
use hyper_util::rt::TokioExecutor;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use url::Url;

pub(super) const LATEST_PROTOCOL: &str = "2025-11-25";
const PROTOCOL_VERSIONS: [&str; 5] = [
    LATEST_PROTOCOL,
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
    "2024-10-07",
];
pub(super) const CONNECT_TIMEOUT: Duration = Duration::from_millis(4_000);
const CALL_TIMEOUT: Duration = Duration::from_millis(49_000);
const CANCEL_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_RESPONSE_BYTES: usize = 32 * 1_024 * 1_024;
const MAX_NOTIFICATION_BYTES: usize = 64 * 1_024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum CallError {
    Cancelled,
    Failed,
    /// Upstream HTTP server explicitly rejected the request before execution (e.g. 400/401/403/413/415/503).
    Rejected {
        status: u16,
        code: String,
        message: String,
        retire_session: bool,
    },
}

type HttpClient = Client<HttpConnector, Full<Bytes>>;

pub(super) fn supported_protocol(version: &str) -> bool {
    PROTOCOL_VERSIONS.contains(&version)
}

fn next_id() -> String {
    static INSTANCE: OnceLock<String> = OnceLock::new();
    static SEQUENCE: AtomicU64 = AtomicU64::new(1);
    let prefix = INSTANCE.get_or_init(|| {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        format!("facade-{}-{stamp:x}", std::process::id())
    });
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{sequence:x}")
}

pub(super) struct Session {
    client: HttpClient,
    uri: Uri,
    authority: HeaderValue,
    authorization: HeaderValue,
    protocol: Option<HeaderValue>,
    id: Option<HeaderValue>,
}

impl Session {
    pub async fn connect(url: Url, token: String, server_info: Value) -> Result<Self, CallError> {
        let port = url.port_or_known_default().ok_or(CallError::Failed)?;
        let authority = &url[url::Position::BeforeHost..url::Position::AfterPort];
        let authority = HeaderValue::from_str(authority).map_err(|_| CallError::Failed)?;
        let uri = format!("http://127.0.0.1:{port}/mcp")
            .parse()
            .map_err(|_| CallError::Failed)?;
        let mut authorization =
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| CallError::Failed)?;
        authorization.set_sensitive(true);
        let mut connector = HttpConnector::new();
        connector.set_connect_timeout(Some(CONNECT_TIMEOUT));
        let client = Client::builder(TokioExecutor::new())
            .pool_max_idle_per_host(0)
            .retry_canceled_requests(false)
            .build(connector);
        let mut session = Self {
            client,
            uri,
            authority,
            authorization,
            protocol: None,
            id: None,
        };
        let request_id = json!(next_id());
        let response = session.post(json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "initialize",
            "params": { "protocolVersion": LATEST_PROTOCOL, "capabilities": {}, "clientInfo": server_info },
        })).await?;
        if let Some(session_id) = response.headers().get("mcp-session-id") {
            let value = session_id.as_bytes();
            if value.is_empty() || value.len() > 4_096 || !value.iter().all(u8::is_ascii_graphic) {
                return Err(CallError::Failed);
            }
            let mut session_id = session_id.clone();
            session_id.set_sensitive(true);
            session.id = Some(session_id);
        }
        let result = read_response(response, &request_id).await?;
        let version = result
            .get("protocolVersion")
            .and_then(Value::as_str)
            .filter(|version| supported_protocol(version))
            .ok_or(CallError::Failed)?;
        if !result.get("capabilities").is_some_and(Value::is_object)
            || result
                .pointer("/serverInfo/name")
                .and_then(Value::as_str)
                .is_none()
            || result
                .pointer("/serverInfo/version")
                .and_then(Value::as_str)
                .is_none()
        {
            return Err(CallError::Failed);
        }
        session.protocol = Some(HeaderValue::from_str(version).map_err(|_| CallError::Failed)?);
        session.notify("notifications/initialized", None).await?;
        Ok(session)
    }

    async fn post(&self, body: Value) -> Result<Response<Incoming>, CallError> {
        let mut request = Request::builder()
            .method(Method::POST)
            .uri(self.uri.clone())
            .header(header::HOST, &self.authority)
            .header(header::AUTHORIZATION, &self.authorization)
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONNECTION, "close")
            .header("x-communication-core-shared-facade", "1");
        if let Some(version) = &self.protocol {
            request = request.header("mcp-protocol-version", version);
        }
        if let Some(id) = &self.id {
            request = request.header("mcp-session-id", id);
        }
        let data = serde_json::to_vec(&body).map_err(|_| CallError::Failed)?;
        let request = request
            .body(Full::new(Bytes::from(data)))
            .map_err(|_| CallError::Failed)?;
        let response = self
            .client
            .request(request)
            .await
            .map_err(|_| CallError::Failed)?;
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let code_u16 = status.as_u16();
        // Distinguish explicit pre-execution HTTP rejections (400/413/415/503) from
        // ambiguous/unknown/auth outcomes (401/403/504/500/connection drop) so local credential
        // or host mismatches stay protocol-level `isError: true` and unknown outcomes stay Fail-Closed.
        if matches!(code_u16, 400 | 413 | 415 | 503) {
            let body_bytes = http_body_util::Limited::new(response.into_body(), 8 * 1024)
                .collect()
                .await
                .ok()
                .map(|c| c.to_bytes());
            let parsed_err = body_bytes
                .as_deref()
                .and_then(|b| serde_json::from_slice::<Value>(b).ok());
            let upstream_code = parsed_err
                .as_ref()
                .and_then(|v| {
                    v.pointer("/error/data/code")
                        .or_else(|| v.pointer("/error/code"))
                        .and_then(Value::as_str)
                })
                .unwrap_or("");
            let (code, message, retire_session) = match code_u16 {
                413 => (
                    "payload_too_large".to_string(),
                    "请求体超过核心单次 HTTP 上限，本次调用尚未执行（请精简正文或改为附件传路径）".to_string(),
                    false,
                ),
                503 => (
                    "core_busy".to_string(),
                    if upstream_code == "server_closed" {
                        "交流核心正在热切或关闭，本次请求未执行，请稍后再试".to_string()
                    } else {
                        "交流核心当前并发繁忙（HTTP 503），本次请求未执行，请稍后再试".to_string()
                    },
                    true,
                ),
                400 | 415 => (
                    "invalid_input".to_string(),
                    format!("核心拒绝了本次请求格式（HTTP {code_u16}），本次调用尚未执行"),
                    false,
                ),
                _ => unreachable!(),
            };
            return Err(CallError::Rejected {
                status: code_u16,
                code,
                message,
                retire_session,
            });
        }
        Err(CallError::Failed)
    }

    async fn notify(&self, method: &str, params: Option<Value>) -> Result<(), CallError> {
        let mut item = json!({ "jsonrpc": "2.0", "method": method });
        if let Some(params) = params {
            item["params"] = params;
        }
        let mut body = self.post(item).await?.into_body();
        let mut remaining = MAX_NOTIFICATION_BYTES;
        while let Some(frame) = body.frame().await {
            if let Ok(data) = frame.map_err(|_| CallError::Failed)?.into_data() {
                remaining = remaining.checked_sub(data.len()).ok_or(CallError::Failed)?;
            }
        }
        Ok(())
    }

    pub async fn call(
        &self,
        name: &str,
        arguments: Value,
        stop: &CancellationToken,
    ) -> Result<Value, CallError> {
        if stop.is_cancelled() {
            return Err(CallError::Cancelled);
        }
        let request_id = json!(next_id());
        let request = async {
            let response = self
                .post(json!({
                    "jsonrpc": "2.0", "id": request_id, "method": "tools/call",
                    "params": { "name": name, "arguments": arguments },
                }))
                .await?;
            read_response(response, &request_id).await
        };
        let failure = tokio::select! {
            biased;
            _ = stop.cancelled() => CallError::Cancelled,
            result = timeout(CALL_TIMEOUT, request) => match result {
                Ok(result) => return result,
                Err(_) => CallError::Failed,
            },
        };
        let _ = timeout(
            CANCEL_TIMEOUT,
            self.notify(
                "notifications/cancelled",
                Some(json!({ "requestId": request_id })),
            ),
        )
        .await;
        Err(failure)
    }
}

fn matching_response(message: Value, request_id: &Value) -> Result<Option<Value>, CallError> {
    if message.get("id") != Some(request_id) {
        return Ok(None);
    }
    if message.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
        || !message.as_object().is_some_and(|object| {
            object.len() == 3
                && object
                    .keys()
                    .all(|key| matches!(key.as_str(), "id" | "jsonrpc" | "result"))
        })
    {
        return Err(CallError::Failed);
    }
    message
        .get("result")
        .filter(|result| result.is_object())
        .cloned()
        .map(Some)
        .ok_or(CallError::Failed)
}

async fn read_response(
    response: Response<Incoming>,
    request_id: &Value,
) -> Result<Value, CallError> {
    if response.status() == StatusCode::ACCEPTED {
        return Err(CallError::Failed);
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|header| header.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .unwrap_or_default();
    if content_type.eq_ignore_ascii_case("text/event-stream") {
        return read_sse(response.into_body(), request_id).await;
    }
    if !content_type.eq_ignore_ascii_case("application/json") {
        return Err(CallError::Failed);
    }
    let bytes = http_body_util::Limited::new(response.into_body(), MAX_RESPONSE_BYTES)
        .collect()
        .await
        .map_err(|_| CallError::Failed)?
        .to_bytes();
    let parsed: Value = serde_json::from_slice(&bytes).map_err(|_| CallError::Failed)?;
    match parsed {
        Value::Array(messages) => {
            let mut selected = None;
            for message in messages {
                if let Some(result) = matching_response(message, request_id)? {
                    if selected.replace(result).is_some() {
                        return Err(CallError::Failed);
                    }
                }
            }
            selected.ok_or(CallError::Failed)
        }
        message => matching_response(message, request_id)?.ok_or(CallError::Failed),
    }
}

async fn read_sse(mut body: Incoming, request_id: &Value) -> Result<Value, CallError> {
    let mut decoder = SseDecoder::default();
    let mut consumed = 0usize;
    while let Some(frame) = body.frame().await {
        if let Ok(chunk) = frame.map_err(|_| CallError::Failed)?.into_data() {
            consumed = consumed.saturating_add(chunk.len());
            if consumed > MAX_RESPONSE_BYTES {
                return Err(CallError::Failed);
            }
            if let Some(result) = decoder.push(&chunk, request_id)? {
                return Ok(result);
            }
        }
    }
    Err(CallError::Failed)
}

#[derive(Default)]
struct SseDecoder {
    line: Vec<u8>,
    data: Vec<u8>,
    pending_lf: bool,
    first_line_read: bool,
    custom_event: bool,
}

impl SseDecoder {
    fn push(&mut self, bytes: &[u8], request_id: &Value) -> Result<Option<Value>, CallError> {
        for &byte in bytes {
            if std::mem::take(&mut self.pending_lf) && byte == b'\n' {
                continue;
            }
            if byte == b'\r' || byte == b'\n' {
                self.pending_lf = byte == b'\r';
                if let Some(result) = self.finish_line(request_id)? {
                    return Ok(Some(result));
                }
            } else {
                self.line.push(byte);
            }
        }
        Ok(None)
    }

    fn finish_line(&mut self, request_id: &Value) -> Result<Option<Value>, CallError> {
        let line = if self.first_line_read {
            self.line.as_slice()
        } else {
            self.first_line_read = true;
            self.line
                .strip_prefix(&[0xef, 0xbb, 0xbf])
                .unwrap_or(&self.line)
        };
        if line.is_empty() {
            let result = if self.data.is_empty() || self.custom_event {
                Ok(None)
            } else {
                match serde_json::from_slice(&self.data) {
                    Ok(message) => matching_response(message, request_id),
                    Err(_) => Ok(None),
                }
            };
            self.data.clear();
            self.line.clear();
            self.custom_event = false;
            return result;
        }
        let colon = line
            .iter()
            .position(|byte| *byte == b':')
            .unwrap_or(line.len());
        let field = &line[..colon];
        let value = line.get(colon + 1..).unwrap_or_default();
        let value = value.strip_prefix(b" ").unwrap_or(value);
        match field {
            b"event" => self.custom_event = !value.is_empty() && value != b"message",
            b"data" => {
                self.data.extend(value);
                self.data.push(b'\n');
            }
            _ => {}
        }
        self.line.clear();
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::{matching_response, CallError, SseDecoder};
    use serde_json::json;

    #[test]
    fn split_sse_preserves_only_the_matching_result() {
        let mut decoder = SseDecoder::default();
        let id = json!("fixture-call");
        let ignored = b"\xef\xbb\xbf: keep alive\r";
        assert_eq!(decoder.push(ignored, &id).unwrap(), None);
        let unrelated = b"\n\r\nid: 1\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":\"other\",\"result\":{}}\n\n";
        assert_eq!(decoder.push(unrelated, &id).unwrap(), None);
        let result = b"event: message\r\ndata: {\"jsonrpc\":\"2.0\",\r\ndata: \"id\":\"fixture-call\",\"result\":{\"ok\":true}}\r\n\r";
        assert_eq!(
            decoder.push(result, &id).unwrap(),
            Some(json!({ "ok": true }))
        );
    }

    #[test]
    fn error_on_matching_id_is_not_an_accepted_result() {
        let id = json!("fixture-call");
        let result = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32603, "message": "fixture" } });
        assert_eq!(matching_response(result, &id), Err(CallError::Failed));
    }
}
