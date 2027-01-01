use super::{Notice, is_redirected, reply::read_reply};
use crate::{ident, now, uid};
use anyhow::{Context, Result, bail, ensure};
use reqwest::{Client, Response, StatusCode, header};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::Read;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;
use url::Url;
use zeroize::Zeroizing;

const MAX_FILE_BYTES: usize = 64 * 1024;
const PROTOCOL: &str = "2025-11-25";
const REQUEST_TIMEOUT_MS: u64 = 15_000;

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
struct Address {
    machine_id: String,
    host: String,
    surface: String,
    conversation_id: String,
}

#[derive(Deserialize)]
struct Scope {
    machine_id: String,
    host: String,
    surface: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Target {
    machine_id: Option<String>,
    host: String,
    surface: Option<String>,
    conversation_id: String,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
pub(super) struct Route {
    caller: Address,
    target: Address,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Receipt {
    message_id: String,
    delivery_id: Option<String>,
    duplicate: bool,
}

pub(super) enum Outcome {
    Accepted(Receipt),
    Retry(&'static str),
    Blocked(&'static str),
    Unknown,
}

#[derive(Deserialize)]
pub(super) struct Settings {
    connection_file: PathBuf,
    caller: Address,
    #[serde(default)]
    trusted_recipients: Vec<Address>,
    #[serde(default)]
    trusted_scopes: Vec<Scope>,
}

#[derive(Deserialize)]
struct Profile {
    #[serde(default, deserialize_with = "present")]
    endpoint_file: Option<PathBuf>,
    identity: Address,
    #[serde(default, deserialize_with = "present")]
    caller_scope: Option<Scope>,
    token: String,
}

fn present<'de, Field: Deserialize<'de>, Decoder: serde::Deserializer<'de>>(
    decoder: Decoder,
) -> std::result::Result<Option<Field>, Decoder::Error> {
    Field::deserialize(decoder).map(Some)
}

#[derive(Deserialize)]
struct Endpoint {
    version: u64,
    state: String,
    owner_id: String,
    pid: u32,
    endpoint_file: PathBuf,
    config_path: PathBuf,
    state_dir: PathBuf,
    started_at: String,
    url: String,
}

pub(super) struct Connection {
    client: Client,
    endpoint: Url,
    authorization: header::HeaderValue,
    shared_facade: bool,
}

fn valid_component(value: &str, maximum: usize) -> bool {
    !value.is_empty()
        && value.len() <= maximum
        && value.trim() == value
        && !value
            .chars()
            .any(|character| character == '*' || character.is_control())
}

fn model_host(value: &str) -> bool {
    matches!(
        value,
        "codex" | "antigravity" | "windsurf" | "claude-code" | "dsh"
    )
}

impl Address {
    fn valid(&self) -> bool {
        valid_component(&self.machine_id, 128)
            && self.host.len() <= 64
            && ident(&self.host)
            && valid_component(&self.surface, 64)
            && valid_component(&self.conversation_id, 256)
    }
}

impl Scope {
    fn covers(&self, address: &Address) -> bool {
        self.machine_id == address.machine_id
            && self.host == address.host
            && self.surface == address.surface
    }

    fn recipient(&self, request: &Target) -> Option<Address> {
        if self.host != request.host
            || request
                .machine_id
                .as_ref()
                .is_some_and(|machine| machine != &self.machine_id)
            || request
                .surface
                .as_ref()
                .is_some_and(|surface| surface != &self.surface)
        {
            return None;
        }
        Some(Address {
            machine_id: self.machine_id.clone(),
            host: self.host.clone(),
            surface: self.surface.clone(),
            conversation_id: request.conversation_id.clone(),
        })
    }
}

impl Profile {
    fn shared_for(&self, caller: &Address) -> Result<bool> {
        ensure!(caller.valid(), "NOTICE_CALLER_UNVERIFIED");
        match &self.caller_scope {
            None if &self.identity == caller => Ok(false),
            Some(scope)
                if self.identity.conversation_id == "*"
                    && scope.covers(&self.identity)
                    && scope.covers(caller) =>
            {
                Ok(true)
            }
            _ => bail!("NOTICE_CALLER_UNVERIFIED"),
        }
    }
}

impl Target {
    pub(super) fn parse(raw: &Value) -> Option<Self> {
        if ["machine_id", "surface"]
            .iter()
            .any(|key| raw.get(*key).is_some_and(Value::is_null))
        {
            return None;
        }
        let target = serde_json::from_value::<Self>(raw.clone()).ok()?;
        (model_host(&target.host)
            && valid_component(&target.conversation_id, 256)
            && target
                .machine_id
                .as_deref()
                .is_none_or(|value| valid_component(value, 128))
            && target
                .surface
                .as_deref()
                .is_none_or(|value| valid_component(value, 64)))
        .then_some(target)
    }

    fn matches(&self, address: &Address) -> bool {
        self.host == address.host
            && self.conversation_id == address.conversation_id
            && self
                .machine_id
                .as_ref()
                .is_none_or(|value| value == &address.machine_id)
            && self
                .surface
                .as_ref()
                .is_none_or(|value| value == &address.surface)
    }
}

impl Settings {
    pub(super) fn from_config(config: &Value) -> Option<Self> {
        if config["notify_enabled"].as_bool() != Some(true) {
            return None;
        }
        if config["communication"]["trusted_scopes"]
            .as_array()
            .is_some_and(|scopes| {
                scopes.iter().any(|scope| {
                    scope.as_object().is_none_or(|fields| {
                        fields
                            .keys()
                            .any(|key| !matches!(key.as_str(), "machine_id" | "host" | "surface"))
                    })
                })
            })
        {
            return None;
        }
        let settings = serde_json::from_value::<Self>(config["communication"].clone()).ok()?;
        (absolute_local(&settings.connection_file)
            && settings.caller.valid()
            && (1..=128)
                .contains(&(settings.trusted_recipients.len() + settings.trusted_scopes.len()))
            && settings
                .trusted_recipients
                .iter()
                .all(|address| address.valid() && model_host(&address.host))
            && settings.trusted_scopes.iter().all(|scope| {
                scope.machine_id == settings.caller.machine_id
                    && model_host(&scope.host)
                    && valid_component(&scope.surface, 64)
            }))
        .then_some(settings)
    }

    pub(super) fn route(&self, request: &Target) -> Option<Route> {
        let mut exact = self
            .trusted_recipients
            .iter()
            .filter(|address| request.matches(address));
        let mut dynamic = self
            .trusted_scopes
            .iter()
            .filter_map(|scope| scope.recipient(request));
        let target = match (exact.next(), dynamic.next()) {
            (Some(address), Some(candidate)) if address != &candidate => return None,
            (Some(address), _) => address.clone(),
            (None, candidate) => candidate?,
        };
        if exact.next().is_some() || dynamic.next().is_some() {
            return None;
        }
        Some(Route {
            caller: self.caller.clone(),
            target,
        })
    }
}

fn absolute_local(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        matches!(path.components().next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
    }
    #[cfg(not(windows))]
    {
        true
    }
}

fn private_json<T: DeserializeOwned>(path: &Path, credential: bool) -> Result<T> {
    ensure!(absolute_local(path), "NOTICE_CONNECTION_PATH_UNSAFE");
    let initial =
        fs::symlink_metadata(path).map_err(|_| anyhow::anyhow!("NOTICE_CONNECTION_UNAVAILABLE"))?;
    ensure!(
        initial.is_file() && !is_redirected(&initial),
        "NOTICE_CONNECTION_PATH_UNSAFE"
    );
    let canonical =
        fs::canonicalize(path).map_err(|_| anyhow::anyhow!("NOTICE_CONNECTION_UNAVAILABLE"))?;
    ensure!(absolute_local(&canonical), "NOTICE_CONNECTION_PATH_UNSAFE");
    let file =
        File::open(canonical).map_err(|_| anyhow::anyhow!("NOTICE_CONNECTION_UNAVAILABLE"))?;
    let metadata = file
        .metadata()
        .map_err(|_| anyhow::anyhow!("NOTICE_CONNECTION_UNAVAILABLE"))?;
    ensure!(
        metadata.is_file() && metadata.len() <= MAX_FILE_BYTES as u64,
        "NOTICE_CONNECTION_FILE_INVALID"
    );
    #[cfg(unix)]
    if credential {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            metadata.permissions().mode() & 0o077 == 0,
            "NOTICE_CONNECTION_FILE_UNPROTECTED"
        );
    }
    #[cfg(not(unix))]
    let _ = credential;
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(MAX_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| anyhow::anyhow!("NOTICE_CONNECTION_UNAVAILABLE"))?;
    ensure!(
        bytes.len() <= MAX_FILE_BYTES,
        "NOTICE_CONNECTION_FILE_INVALID"
    );
    serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
        .map_err(|_| anyhow::anyhow!("NOTICE_CONNECTION_FILE_INVALID"))
}

fn loopback(raw: &str) -> Option<Url> {
    let authority = raw.strip_prefix("http://")?.strip_suffix("/mcp")?;
    let url = Url::parse(raw).ok()?;
    let host = url.host_str()?;
    let port = url.port_or_known_default()?;
    let port_suffix = authority.strip_prefix(host)?;
    if !port_suffix.is_empty() {
        let digits = port_suffix.strip_prefix(':')?;
        if digits.is_empty()
            || digits.len() > 5
            || !digits.bytes().all(|byte| byte.is_ascii_digit())
            || digits.parse::<u16>().ok() != Some(port)
        {
            return None;
        }
    }
    (url.scheme() == "http"
        && matches!(host, "127.0.0.1" | "localhost" | "[::1]")
        && port != 0
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == "/mcp"
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

impl Connection {
    pub(super) fn from_files(settings: &Settings) -> Result<Self> {
        let mut profile: Profile = private_json(&settings.connection_file, true)?;
        let token = Zeroizing::new(std::mem::take(&mut profile.token));
        let shared_facade = profile.shared_for(&settings.caller)?;
        let endpoint_file = profile.endpoint_file.unwrap_or_else(|| {
            settings
                .connection_file
                .with_file_name("active-service.endpoint.json")
        });
        let endpoint: Endpoint = private_json(&endpoint_file, false)?;
        ensure!(
            endpoint.version == 1
                && endpoint.state == "listening"
                && endpoint.pid != 0
                && valid_component(&endpoint.owner_id, 256)
                && valid_component(&endpoint.started_at, 128)
                && chrono::DateTime::parse_from_rfc3339(&endpoint.started_at).is_ok()
                && absolute_local(&endpoint.config_path)
                && absolute_local(&endpoint.state_dir)
                && absolute_local(&endpoint.endpoint_file)
                && fs::canonicalize(&endpoint.endpoint_file)
                    .ok()
                    .zip(fs::canonicalize(&endpoint_file).ok())
                    .is_some_and(|(recorded, opened)| recorded == opened),
            "NOTICE_ENDPOINT_UNVERIFIED"
        );
        let endpoint = loopback(&endpoint.url).context("NOTICE_ENDPOINT_UNSAFE")?;
        let bearer = token.trim_end_matches('=');
        ensure!(
            !bearer.is_empty()
                && token.len() <= 4096
                && bearer.bytes().all(|byte| byte.is_ascii_alphanumeric()
                    || matches!(byte, b'.' | b'_' | b'~' | b'+' | b'/' | b'-')),
            "NOTICE_CREDENTIAL_INVALID"
        );
        let header = Zeroizing::new(format!("Bearer {}", token.as_str()));
        let mut authorization =
            header::HeaderValue::from_str(&header).context("NOTICE_CREDENTIAL_INVALID")?;
        authorization.set_sensitive(true);
        let client = Client::builder()
            .no_proxy()
            .resolve("localhost", SocketAddr::from(([127, 0, 0, 1], 0)))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .http1_only()
            .pool_max_idle_per_host(0)
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_millis(REQUEST_TIMEOUT_MS))
            .build()
            .map_err(|_| anyhow::anyhow!("NOTICE_CLIENT_UNAVAILABLE"))?;
        Ok(Self {
            client,
            endpoint,
            authorization,
            shared_facade,
        })
    }

    async fn post(&self, body: &Value, version: &str) -> reqwest::Result<Response> {
        let mut request = self
            .client
            .post(self.endpoint.clone())
            .header(header::AUTHORIZATION, self.authorization.clone())
            .header(header::ACCEPT, "application/json, text/event-stream")
            .header("MCP-Protocol-Version", version);
        if self.shared_facade {
            request = request.header("X-Communication-Core-Shared-Facade", "1");
        }
        request.json(body).send().await
    }

    pub(super) async fn handshake(&self) -> std::result::Result<String, Outcome> {
        let request_id = uid("notice_init_");
        let response = self.post(&json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "initialize",
            "params": {
                "protocolVersion": PROTOCOL,
                "capabilities": {},
                "clientInfo": { "name": "superswarm-core", "version": env!("CARGO_PKG_VERSION") }
            }
        }), PROTOCOL).await.map_err(|_| Outcome::Retry("NOTICE_CORE_UNREACHABLE"))?;
        if matches!(
            response.status(),
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
        ) {
            return Err(Outcome::Blocked("NOTICE_CORE_AUTH_REJECTED"));
        }
        if matches!(
            response.status(),
            StatusCode::INTERNAL_SERVER_ERROR
                | StatusCode::BAD_GATEWAY
                | StatusCode::SERVICE_UNAVAILABLE
                | StatusCode::GATEWAY_TIMEOUT
                | StatusCode::TOO_MANY_REQUESTS
        ) {
            return Err(Outcome::Retry("NOTICE_CORE_BUSY"));
        }
        if response.status() != StatusCode::OK {
            return Err(Outcome::Blocked("NOTICE_CORE_HANDSHAKE_REJECTED"));
        }
        let packet = read_reply(response, &request_id)
            .await
            .ok_or(Outcome::Retry("NOTICE_CORE_HANDSHAKE_UNCONFIRMED"))?;
        let result = rpc_result(&packet, &request_id)
            .ok_or(Outcome::Blocked("NOTICE_CORE_PROTOCOL_UNVERIFIED"))?;
        let version = result["protocolVersion"]
            .as_str()
            .filter(|version| matches!(*version, PROTOCOL | "2025-06-18" | "2025-03-26"))
            .ok_or(Outcome::Blocked("NOTICE_CORE_PROTOCOL_UNVERIFIED"))?;
        if !result["capabilities"]["tools"].is_object()
            || !matches!(
                result["serverInfo"]["name"].as_str(),
                Some("communication-core-mcp" | "communication-core-rust")
            )
        {
            return Err(Outcome::Blocked("NOTICE_CORE_PROTOCOL_UNVERIFIED"));
        }
        let initialized = self
            .post(
                &json!({
                    "jsonrpc": "2.0",
                    "method": "notifications/initialized"
                }),
                version,
            )
            .await
            .map_err(|_| Outcome::Retry("NOTICE_CORE_HANDSHAKE_UNCONFIRMED"))?;
        if initialized.status() != StatusCode::ACCEPTED {
            return Err(Outcome::Retry("NOTICE_CORE_HANDSHAKE_UNCONFIRMED"));
        }
        Ok(version.to_owned())
    }

    pub(super) async fn send(&self, notice: &Notice, version: &str) -> Outcome {
        if notice
            .in_flight
            .is_none_or(|flight| flight.lock_until <= now().saturating_add(REQUEST_TIMEOUT_MS))
        {
            return Outcome::Retry("NOTICE_SEND_WINDOW_ELAPSED");
        }
        let Ok(arguments) = send_arguments(notice) else {
            return Outcome::Blocked("NOTICE_TASK_STATE_INVALID");
        };
        let request = json!({
            "jsonrpc": "2.0",
            "id": notice.dedupe_key,
            "method": "tools/call",
            "params": { "name": "communication_send_message", "arguments": arguments }
        });
        let response = match self.post(&request, version).await {
            Ok(response) => response,
            Err(error) if error.is_connect() && !error.is_timeout() => {
                return Outcome::Retry("NOTICE_CORE_CONNECT_FAILED");
            }
            Err(_) => return Outcome::Unknown,
        };
        let status = response.status();
        let Some(packet) = read_reply(response, &notice.dedupe_key).await else {
            return Outcome::Unknown;
        };
        classify(status, &packet, &notice.dedupe_key)
    }
}

pub(super) fn message_text(notice: &Notice) -> Result<String> {
    let status = match notice.terminal.as_str() {
        "completed" => "已完成",
        "failed" => "已失败",
        "cancelled" => "已取消",
        "expired" => "已过期",
        _ => bail!("NOTICE_TASK_STATE_INVALID"),
    };
    let mut body = format!(
        "SuperSwarm 任务 {}{status}。可用 swarm_collect 查看结果。",
        notice.task_id
    );
    if let Some(reason) = notice.stop_reason {
        body.push_str(reason.description().1);
    }
    if let Some(delivery) = notice.steer_delivery {
        body.push_str(&delivery.note());
    }
    if notice.artifact_count > 0 {
        body.push_str(&format!(
            "当前有 {} 件产物，逻辑目录为 workspaces/{}/outbox/，请以任务产物清单为准。",
            notice.artifact_count, notice.task_id
        ));
    }
    Ok(body)
}

fn send_arguments(notice: &Notice) -> Result<Value> {
    let route = notice.route.as_ref().context("NOTICE_TARGET_NOT_TRUSTED")?;
    let body = notice
        .wire_text
        .as_deref()
        .context("NOTICE_TEXT_UNRESERVED")?;
    Ok(json!({
        "caller": route.caller,
        "target": route.target,
        "dedupe_key": notice.dedupe_key,
        "text": body,
        "delivery_policy": "next_model_boundary",
        "reply_required": false
    }))
}

fn rpc_result<'a>(packet: &'a Value, request_id: &str) -> Option<&'a Value> {
    if packet["jsonrpc"].as_str() != Some("2.0")
        || packet["id"].as_str() != Some(request_id)
        || !packet.as_object().is_some_and(|object| object.len() == 3)
    {
        return None;
    }
    packet.get("result").filter(|result| result.is_object())
}

fn classify(status: StatusCode, packet: &Value, request_id: &str) -> Outcome {
    if status != StatusCode::OK {
        if packet["jsonrpc"].as_str() == Some("2.0")
            && packet.get("id").is_some_and(Value::is_null)
            && packet.as_object().is_some_and(|object| object.len() == 3)
            && packet["error"]["code"].as_i64() == Some(-32000)
        {
            let code = packet.pointer("/error/data/code").and_then(Value::as_str);
            return match (status, code) {
                (StatusCode::SERVICE_UNAVAILABLE, Some("busy" | "server_closed")) => {
                    Outcome::Retry("NOTICE_CORE_BUSY")
                }
                (StatusCode::UNAUTHORIZED, Some("unauthorized"))
                | (StatusCode::FORBIDDEN, Some("invalid_host" | "invalid_origin")) => {
                    Outcome::Blocked("NOTICE_CORE_AUTH_REJECTED")
                }
                _ => Outcome::Unknown,
            };
        }
        return Outcome::Unknown;
    }
    let Some(result) = rpc_result(packet, request_id) else {
        return Outcome::Unknown;
    };
    let structured = &result["structuredContent"];
    if result["isError"].as_bool() == Some(true) || structured["ok"].as_bool() == Some(false) {
        return match structured["error"]["code"].as_str() {
            Some(
                "caller_mismatch" | "forbidden" | "invalid_input" | "target_not_found"
                | "dedupe_conflict",
            ) => Outcome::Blocked("NOTICE_CORE_REQUEST_REJECTED"),
            _ => Outcome::Unknown,
        };
    }
    let Some(message_id) = structured
        .pointer("/message/message_id")
        .and_then(Value::as_str)
        .filter(|value| valid_component(value, 256))
    else {
        return Outcome::Unknown;
    };
    let Some(duplicate) = structured["duplicate"].as_bool() else {
        return Outcome::Unknown;
    };
    if structured
        .pointer("/message/dedupe_key")
        .and_then(Value::as_str)
        .is_some_and(|key| key != request_id)
    {
        return Outcome::Unknown;
    }
    let delivery_id = structured
        .pointer("/delivery/delivery_id")
        .and_then(Value::as_str)
        .filter(|value| valid_component(value, 256))
        .map(str::to_owned);
    Outcome::Accepted(Receipt {
        message_id: message_id.into(),
        delivery_id,
        duplicate,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_literal_loopback_mcp_endpoint_is_accepted() {
        for good in [
            "http://127.0.0.1:1234/mcp",
            "http://localhost:1234/mcp",
            "http://[::1]:1234/mcp",
        ] {
            assert!(loopback(good).is_some());
        }
        for bad in [
            "http://192.0.2.3:1234/mcp",
            "http://127.0.0.2:1234/mcp",
            "http://2130706433:1234/mcp",
            "http://localhost.evil.test:1234/mcp",
            "http://127.0.0.1:1234/a/../mcp",
            "http://user@127.0.0.1:1234/mcp",
            "http://127.0.0.1:0/mcp",
            "http://127.0.0.1:1234/mcp?bad",
            "http://127.0.0.1:1234/mcp#bad",
            "https://127.0.0.1:1234/mcp",
        ] {
            assert!(loopback(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn only_proven_pre_handler_rejection_retries() {
        let busy =
            json!({"jsonrpc":"2.0","id":null,"error":{"code":-32000,"data":{"code":"busy"}}});
        assert!(matches!(
            classify(StatusCode::SERVICE_UNAVAILABLE, &busy, "request"),
            Outcome::Retry(_)
        ));
        assert!(matches!(
            classify(StatusCode::GATEWAY_TIMEOUT, &busy, "request"),
            Outcome::Unknown
        ));
        assert!(matches!(
            classify(StatusCode::SERVICE_UNAVAILABLE, &json!({}), "request"),
            Outcome::Unknown
        ));
        let business = json!({"jsonrpc":"2.0","id":"request","result":{
            "isError": true, "structuredContent": {"ok":false,"error":{"code":"internal_error"}}
        }});
        assert!(matches!(
            classify(StatusCode::OK, &business, "request"),
            Outcome::Unknown
        ));
        let receipt = json!({"jsonrpc":"2.0","id":"request","result":{"structuredContent":{
            "message":{"message_id":"message-example","dedupe_key":"request"},
            "delivery":{"delivery_id":"delivery-example"},"duplicate":true
        }}});
        assert!(matches!(
            classify(StatusCode::OK, &receipt, "request"),
            Outcome::Accepted(Receipt {
                duplicate: true,
                ..
            })
        ));
        assert!(matches!(
            classify(StatusCode::OK, &receipt, "different"),
            Outcome::Unknown
        ));
    }
}
