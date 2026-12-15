use crate::App;
use anyhow::Result;
use axum::{
    body::Bytes,
    http::{
        HeaderMap, HeaderValue, Method, Request, StatusCode,
        header::{ACCEPT, CONNECTION, CONTENT_LENGTH, CONTENT_TYPE, HOST},
    },
};
use http_body_util::{BodyExt, Full};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use serde_json::Value;
use std::{
    collections::HashSet,
    fmt::{self, Display},
    net::{IpAddr, SocketAddr},
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::{TcpStream, lookup_host},
    task::JoinHandle,
    time::timeout,
};
use tokio_rustls::{
    TlsConnector,
    rustls::{ClientConfig, RootCertStore, crypto::ring, pki_types::ServerName},
};
use url::{Host, Position, Url};

mod doh;
#[cfg(test)]
mod tests;

const BODY_LIMIT: usize = 256 * 1024;
const DISCOVERY_LIMIT: usize = 8192;
const DISCOVERY_PATH: &str = "/.well-known/oauth-protected-resource";
const DEFAULT_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_DOH_URL: &str = "https://1.1.1.1/dns-query";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CallbackError {
    InvalidUrl,
    PayloadTooLarge,
    DnsFailed,
    NonPublicAddress,
    ResponseTooLarge,
    Timeout,
    ConnectionFailed,
    ChallengeFailed,
}

impl CallbackError {
    pub(super) fn reason(self) -> &'static str {
        match self {
            Self::InvalidUrl => "invalid_url",
            Self::PayloadTooLarge => "payload_too_large",
            Self::DnsFailed => "dns_failed",
            Self::NonPublicAddress => "non_public_address",
            Self::ResponseTooLarge => "response_too_large",
            Self::Timeout => "timeout",
            Self::ConnectionFailed => "connection_failed",
            Self::ChallengeFailed => "challenge_failed",
        }
    }

    pub(super) fn is_reason(reason: &str) -> bool {
        [
            Self::InvalidUrl,
            Self::PayloadTooLarge,
            Self::DnsFailed,
            Self::NonPublicAddress,
            Self::ResponseTooLarge,
            Self::Timeout,
            Self::ConnectionFailed,
            Self::ChallengeFailed,
        ]
        .iter()
        .any(|error| error.reason() == reason)
    }

    pub(super) fn retryable(self) -> bool {
        matches!(
            self,
            Self::DnsFailed | Self::Timeout | Self::ConnectionFailed
        )
    }
}

impl Display for CallbackError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.reason())
    }
}

impl std::error::Error for CallbackError {}

type NetResult<Output> = std::result::Result<Output, CallbackError>;

pub(super) struct Reply {
    pub(super) status: StatusCode,
    pub(super) body: Vec<u8>,
    pub(super) content_type: Option<String>,
}

pub(super) fn callback_url(raw: &str) -> NetResult<Url> {
    let Some((scheme, remainder)) = raw.split_once("://") else {
        return Err(CallbackError::InvalidUrl);
    };
    let authority = remainder.split(['/', '?', '#']).next().unwrap_or_default();
    if !scheme.eq_ignore_ascii_case("https")
        || authority.is_empty()
        || authority.contains('@')
        || raw
            .bytes()
            .any(|byte| byte <= 0x20 || matches!(byte, b'\\' | 0x7f))
    {
        return Err(CallbackError::InvalidUrl);
    }
    let url = Url::parse(raw).map_err(|_| CallbackError::InvalidUrl)?;
    if url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(CallbackError::InvalidUrl);
    }
    match url.host().ok_or(CallbackError::InvalidUrl)? {
        Host::Domain(host) if !public_domain(host) => return Err(CallbackError::NonPublicAddress),
        Host::Ipv4(ip) if !public_address(IpAddr::V4(ip)) => {
            return Err(CallbackError::NonPublicAddress);
        }
        Host::Ipv6(ip) if !public_address(IpAddr::V6(ip)) => {
            return Err(CallbackError::NonPublicAddress);
        }
        _ => {}
    }
    Ok(url)
}

fn public_domain(host: &str) -> bool {
    let domain = host.strip_suffix('.').unwrap_or(host);
    let Some((_, suffix)) = domain.rsplit_once('.') else {
        return false;
    };
    domain.len() <= 253
        && suffix.bytes().any(|byte| byte.is_ascii_alphabetic())
        && !matches!(
            suffix,
            "localhost"
                | "local"
                | "localdomain"
                | "internal"
                | "lan"
                | "corp"
                | "home"
                | "test"
                | "invalid"
                | "example"
                | "onion"
                | "alt"
                | "arpa"
        )
        && domain.split('.').all(|label| {
            let bytes = label.as_bytes();
            bytes.len() <= 63
                && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
                && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
                && bytes
                    .iter()
                    .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
        })
}

fn public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => !matches!(
            address.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 0, 0 | 2, _]
                | [192, 88, 99, _]
                | [192, 168, ..]
                | [198, 18..=19, ..]
                | [198, 51, 100, _]
                | [203, 0, 113, _]
        ),
        IpAddr::V6(address) => {
            matches!(address.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    address.segments(),
                    [0x2001, 0x0000..=0x01ff | 0x0db8, ..]
                        | [0x2002, ..]
                        | [0x3fff, 0x0000..=0x0fff, ..]
                )
        }
    }
}

fn checked_addresses(addresses: impl IntoIterator<Item = IpAddr>) -> NetResult<Vec<SocketAddr>> {
    let mut seen = HashSet::new();
    let mut approved = Vec::new();
    for ip in addresses {
        if !public_address(ip) {
            return Err(CallbackError::NonPublicAddress);
        }
        if seen.insert(ip) {
            approved.push(SocketAddr::new(ip, 443));
        }
    }
    if approved.is_empty() {
        return Err(CallbackError::DnsFailed);
    }
    approved.sort_by_key(SocketAddr::is_ipv6);
    Ok(approved)
}

async fn system_addresses(url: &Url) -> NetResult<Vec<SocketAddr>> {
    match url.host().ok_or(CallbackError::InvalidUrl)? {
        Host::Domain(host) => {
            let full_name = format!("{}.", host.trim_end_matches('.'));
            let answers = lookup_host((full_name, 443))
                .await
                .map_err(|_| CallbackError::DnsFailed)?;
            checked_addresses(answers.map(|answer| answer.ip()))
        }
        Host::Ipv4(address) => checked_addresses([IpAddr::V4(address)]),
        Host::Ipv6(address) => checked_addresses([IpAddr::V6(address)]),
    }
}

struct Settings {
    proxy: Option<Url>,
    proxy_hosts: Option<HashSet<String>>,
    doh: Option<Url>,
    doh_via_proxy: bool,
    timeout: Duration,
}

impl Settings {
    fn read(config: &Value) -> NetResult<Self> {
        let proxy = config
            .get("webhook_proxy")
            .map(|value| {
                let raw = value.as_str().ok_or(CallbackError::ConnectionFailed)?;
                let (scheme, remainder) = raw
                    .split_once("://")
                    .ok_or(CallbackError::ConnectionFailed)?;
                let authority = remainder.split('/').next().unwrap_or_default();
                let proxy = Url::parse(raw).map_err(|_| CallbackError::ConnectionFailed)?;
                if !(scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
                    || authority.is_empty()
                    || authority.contains('@')
                    || raw
                        .bytes()
                        .any(|byte| byte <= 0x20 || matches!(byte, b'\\' | 0x7f))
                    || proxy.host().is_none()
                    || !proxy.username().is_empty()
                    || proxy.password().is_some()
                    || proxy.query().is_some()
                    || proxy.fragment().is_some()
                    || proxy.path() != "/"
                {
                    return Err(CallbackError::ConnectionFailed);
                }
                Ok(proxy)
            })
            .transpose()?;
        let proxy_hosts =
            if let (Some(_), Some(hosts)) = (&proxy, config.get("webhook_proxy_allowed_hosts")) {
                let mut approved = HashSet::new();
                for entry in hosts.as_array().ok_or(CallbackError::InvalidUrl)? {
                    let raw = entry
                        .as_str()
                        .filter(|raw| {
                            !raw.is_empty() && !raw.contains(['/', '?', '#', '@', '*', ':', '%'])
                        })
                        .ok_or(CallbackError::InvalidUrl)?;
                    let url = callback_url(&format!("https://{raw}/"))?;
                    let host = url.domain().ok_or(CallbackError::InvalidUrl)?;
                    approved.insert(host.trim_end_matches('.').to_owned());
                }
                Some(approved)
            } else {
                None
            };
        let configured_doh = config
            .get("doh_url")
            .map(|value| value.as_str().ok_or(CallbackError::DnsFailed))
            .transpose()?;
        let doh_via_proxy = match config.get("doh_via_proxy") {
            Some(value) => value.as_bool().ok_or(CallbackError::DnsFailed)?,
            None => proxy.is_some(),
        };
        if doh_via_proxy && proxy.is_none() {
            return Err(CallbackError::DnsFailed);
        }
        let doh = configured_doh
            .or(proxy.as_ref().map(|_| DEFAULT_DOH_URL))
            .map(callback_url)
            .transpose()?;
        let timeout_ms = match config.get("webhook_timeout_ms") {
            Some(value) => value
                .as_u64()
                .filter(|value| (1..=60_000).contains(value))
                .ok_or(CallbackError::ConnectionFailed)?,
            None => DEFAULT_TIMEOUT_MS,
        };
        Ok(Self {
            proxy,
            proxy_hosts,
            doh,
            doh_via_proxy,
            timeout: Duration::from_millis(timeout_ms),
        })
    }

    fn allow_callback(&self, url: &Url) -> NetResult<()> {
        if self.proxy.is_some() {
            let host = url
                .domain()
                .ok_or(CallbackError::InvalidUrl)?
                .trim_end_matches('.');
            if self.doh.is_none() {
                return Err(CallbackError::DnsFailed);
            }
            if self
                .proxy_hosts
                .as_ref()
                .is_some_and(|approved| !approved.contains(host))
            {
                return Err(CallbackError::InvalidUrl);
            }
        }
        Ok(())
    }

    async fn target_addresses(&self, url: &Url) -> NetResult<Vec<SocketAddr>> {
        match (self.doh.as_ref(), url.domain()) {
            (Some(resolver), Some(host)) => {
                let proxy = self.proxy.as_ref().filter(|_| self.doh_via_proxy);
                doh::resolve(resolver, proxy, host, self.timeout).await
            }
            _ if self.proxy.is_some() => Err(CallbackError::DnsFailed),
            _ => system_addresses(url).await,
        }
    }
}

pub(super) fn check_policy(app: &App, url: &Url) -> NetResult<()> {
    Settings::read(&app.config)?.allow_callback(url)
}

trait Socket: AsyncRead + AsyncWrite + Unpin + Send {}

impl<Stream: AsyncRead + AsyncWrite + Unpin + Send> Socket for Stream {}

type BoxSocket = Box<dyn Socket>;

struct ScopedConnection<Output>(JoinHandle<Output>);

impl<Output> Drop for ScopedConnection<Output> {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn tls(stream: BoxSocket, url: &Url) -> NetResult<BoxSocket> {
    static CONFIG: OnceLock<NetResult<Arc<ClientConfig>>> = OnceLock::new();
    let config = CONFIG
        .get_or_init(|| {
            let roots = RootCertStore {
                roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
            };
            let builder = ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
                .with_safe_default_protocol_versions()
                .map_err(|_| CallbackError::ConnectionFailed)?;
            Ok(Arc::new(
                builder.with_root_certificates(roots).with_no_client_auth(),
            ))
        })
        .as_ref()
        .map_err(|error| *error)?;
    let secure = TlsConnector::from(Arc::clone(config))
        .connect(tls_server(url)?, stream)
        .await
        .map_err(|_| CallbackError::ConnectionFailed)?;
    Ok(Box::new(secure))
}

fn tls_server(url: &Url) -> NetResult<ServerName<'static>> {
    Ok(match url.host().ok_or(CallbackError::InvalidUrl)? {
        Host::Domain(domain) => ServerName::try_from(domain.trim_end_matches('.').to_owned())
            .map_err(|_| CallbackError::InvalidUrl)?,
        Host::Ipv4(ip) => ServerName::IpAddress(IpAddr::V4(ip).into()),
        Host::Ipv6(ip) => ServerName::IpAddress(IpAddr::V6(ip).into()),
    })
}

fn tunnel_authority(address: SocketAddr) -> NetResult<String> {
    if address.port() != 443 || !public_address(address.ip()) {
        return Err(CallbackError::NonPublicAddress);
    }
    Ok(address.to_string())
}

async fn tunnel(proxy: &Url, target: SocketAddr) -> NetResult<BoxSocket> {
    let host = proxy.host_str().ok_or(CallbackError::ConnectionFailed)?;
    let port = proxy
        .port_or_known_default()
        .ok_or(CallbackError::ConnectionFailed)?;
    let socket = match proxy.host().ok_or(CallbackError::ConnectionFailed)? {
        Host::Ipv4(ip) => TcpStream::connect((ip, port)).await,
        Host::Ipv6(ip) => TcpStream::connect((ip, port)).await,
        Host::Domain(_) => TcpStream::connect((host, port)).await,
    }
    .map_err(|_| CallbackError::ConnectionFailed)?;
    let socket: BoxSocket = Box::new(socket);
    let socket = if proxy.scheme() == "https" {
        tls(socket, proxy).await?
    } else {
        socket
    };
    connect_tunnel(socket, target).await
}

async fn connect_tunnel(socket: BoxSocket, target: SocketAddr) -> NetResult<BoxSocket> {
    let authority = tunnel_authority(target)?;
    let (mut sender, connection) = http1::Builder::new()
        .max_buf_size(32 * 1024)
        .handshake(TokioIo::new(socket))
        .await
        .map_err(|_| CallbackError::ConnectionFailed)?;
    let _connection = ScopedConnection(tokio::spawn(connection.with_upgrades()));
    let request = Request::builder()
        .method(Method::CONNECT)
        .uri(authority.as_str())
        .header(HOST, authority.as_str())
        .body(Full::new(Bytes::new()))
        .map_err(|_| CallbackError::ConnectionFailed)?;
    let response = sender
        .send_request(request)
        .await
        .map_err(|_| CallbackError::ConnectionFailed)?;
    if !response.status().is_success() {
        return Err(CallbackError::ConnectionFailed);
    }
    let socket = hyper::upgrade::on(response)
        .await
        .map_err(|_| CallbackError::ConnectionFailed)?;
    Ok(Box::new(TokioIo::new(socket)))
}

async fn connect_pinned(
    url: &Url,
    addresses: &[SocketAddr],
    proxy: Option<&Url>,
) -> NetResult<BoxSocket> {
    if addresses.is_empty() {
        return Err(CallbackError::DnsFailed);
    }
    if addresses
        .iter()
        .any(|address| address.port() != 443 || !public_address(address.ip()))
    {
        return Err(CallbackError::NonPublicAddress);
    }
    if let Some(proxy) = proxy {
        for &address in addresses {
            match tunnel(proxy, address).await {
                Ok(socket) => return tls(socket, url).await,
                Err(CallbackError::ConnectionFailed) => {}
                Err(error) => return Err(error),
            }
        }
        Err(CallbackError::ConnectionFailed)
    } else {
        let socket = TcpStream::connect(addresses)
            .await
            .map_err(|_| CallbackError::ConnectionFailed)?;
        tls(Box::new(socket), url).await
    }
}

async fn connect_target(url: &Url, settings: &Settings) -> NetResult<BoxSocket> {
    let addresses = settings.target_addresses(url).await?;
    connect_pinned(url, &addresses, settings.proxy.as_ref()).await
}

async fn exchange(
    socket: BoxSocket,
    url: &Url,
    method: Method,
    mut headers: HeaderMap,
    body: Vec<u8>,
    response_limit: usize,
) -> NetResult<Reply> {
    if body.len() > BODY_LIMIT {
        return Err(CallbackError::PayloadTooLarge);
    }
    let host = url.host_str().ok_or(CallbackError::InvalidUrl)?;
    headers.insert(
        HOST,
        HeaderValue::from_str(host).map_err(|_| CallbackError::InvalidUrl)?,
    );
    headers.insert(CONNECTION, HeaderValue::from_static("close"));
    let mut request = Request::builder()
        .method(method)
        .uri(&url[Position::BeforePath..])
        .body(Full::new(Bytes::from(body)))
        .map_err(|_| CallbackError::InvalidUrl)?;
    *request.headers_mut() = headers;
    let (mut sender, connection) = http1::Builder::new()
        .max_buf_size(32 * 1024)
        .handshake(TokioIo::new(socket))
        .await
        .map_err(|_| CallbackError::ConnectionFailed)?;
    let _connection = ScopedConnection(tokio::spawn(connection));
    let mut response = sender
        .send_request(request)
        .await
        .map_err(|_| CallbackError::ConnectionFailed)?;
    let status = response.status();
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let mut body = Vec::new();
    if status.is_success() {
        if response
            .headers()
            .get(CONTENT_LENGTH)
            .and_then(|length| length.to_str().ok()?.parse::<u64>().ok())
            .is_some_and(|length| length > response_limit as u64)
        {
            return Err(CallbackError::ResponseTooLarge);
        }
        while let Some(frame) = response.body_mut().frame().await {
            let frame = frame.map_err(|_| CallbackError::ConnectionFailed)?;
            if let Ok(chunk) = frame.into_data() {
                if chunk.len() > response_limit.saturating_sub(body.len()) {
                    return Err(CallbackError::ResponseTooLarge);
                }
                body.extend_from_slice(&chunk);
            }
        }
    }
    Ok(Reply {
        status,
        body,
        content_type,
    })
}

pub(super) async fn deliver<Prepare>(
    app: &App,
    url: Url,
    prepare: Prepare,
) -> NetResult<Option<Reply>>
where
    Prepare: FnOnce() -> Result<Option<(HeaderMap, Vec<u8>)>>,
{
    let settings = Settings::read(&app.config)?;
    settings.allow_callback(&url)?;
    timeout(settings.timeout, async {
        let socket = connect_target(&url, &settings).await?;
        let Some((headers, body)) = prepare().map_err(|_| CallbackError::ConnectionFailed)? else {
            return Ok(None);
        };
        exchange(socket, &url, Method::POST, headers, body, BODY_LIMIT)
            .await
            .map(Some)
    })
    .await
    .map_err(|_| CallbackError::Timeout)?
}

pub(super) async fn verify(
    app: &App,
    url: Url,
    headers: HeaderMap,
    body: Vec<u8>,
) -> Result<Reply> {
    if body.len() > BODY_LIMIT {
        return Err(CallbackError::PayloadTooLarge.into());
    }
    Ok(deliver(app, url, || Ok(Some((headers, body))))
        .await?
        .ok_or(CallbackError::ChallengeFailed)?)
}

fn ingress_origin(raw: &str) -> NetResult<Url> {
    if raw.len() > 2048 || raw.chars().any(char::is_whitespace) {
        return Err(CallbackError::InvalidUrl);
    }
    let origin = callback_url(raw)?;
    if origin.domain().is_none()
        || origin.query().is_some()
        || origin.path() != "/"
        || raw
            .split_once("://")
            .is_none_or(|(_, rest)| rest.strip_suffix('/').unwrap_or(rest).contains('/'))
    {
        return Err(CallbackError::InvalidUrl);
    }
    Ok(origin)
}

fn discovery_url(raw: &str, configured: &[String]) -> NetResult<Url> {
    let mut endpoint = ingress_origin(raw)?;
    if !configured
        .iter()
        .any(|entry| ingress_origin(entry).is_ok_and(|origin| origin == endpoint))
    {
        return Err(CallbackError::InvalidUrl);
    }
    endpoint.set_path(DISCOVERY_PATH);
    Ok(endpoint)
}

async fn discover(socket: BoxSocket, endpoint: &Url) -> NetResult<bool> {
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    let reply = exchange(
        socket,
        endpoint,
        Method::GET,
        headers,
        Vec::new(),
        DISCOVERY_LIMIT,
    )
    .await?;
    if reply.status != StatusCode::OK {
        return Ok(false);
    }
    let Ok(metadata) = serde_json::from_slice::<Value>(&reply.body) else {
        return Ok(false);
    };
    let origin = endpoint.origin().ascii_serialization();
    let expected = format!("{origin}/mcp");
    Ok(metadata["resource"].as_str() == Some(expected.as_str())
        && metadata["authorization_servers"]
            .as_array()
            .is_some_and(|servers| {
                servers.iter().filter_map(Value::as_str).any(|server| {
                    ingress_origin(server).is_ok_and(|url| url.origin() == endpoint.origin())
                })
            }))
}

pub async fn probe(app: &App, url: &str) -> Result<bool> {
    let configured = app.ingress().map_err(|_| CallbackError::InvalidUrl)?;
    let endpoint = discovery_url(url, &configured)?;
    let settings = Settings::read(&app.config)?;
    let budget = settings.timeout.min(Duration::from_secs(3));
    let result = timeout(budget, async {
        let socket = connect_target(&endpoint, &settings).await?;
        discover(socket, &endpoint).await
    })
    .await
    .map_err(|_| CallbackError::Timeout)?;
    Ok(result?)
}
