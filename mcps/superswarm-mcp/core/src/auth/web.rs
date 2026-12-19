use super::{Failure, Fields, Outcome, TokenFailure, clients, grants};
use crate::{App, Tx, now, sha};
use anyhow::Result;
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{ConnectInfo, RawQuery, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::net::{IpAddr, SocketAddr};

const RATE_WINDOW_MS: u64 = 60_000;
const RATE_PREFIX: &str = "oauth:rate:";

type Peer = Option<Extension<ConnectInfo<SocketAddr>>>;

#[derive(Clone, Copy)]
enum Lane {
    Register,
    Authorize,
    Token,
    Revoke,
}

impl Lane {
    fn limits(self) -> (&'static str, u64, u64) {
        match self {
            Self::Register => ("register", 12, 120),
            Self::Authorize => ("authorize", 30, 240),
            Self::Token => ("token", 60, 600),
            Self::Revoke => ("revoke", 30, 240),
        }
    }
}

pub(super) fn router() -> Router<App> {
    Router::new()
        .route("/oauth/register", post(register))
        .route(
            "/oauth/authorize",
            get(authorize_page).post(authorize_submit),
        )
        .route("/oauth/token", post(token))
        .route("/oauth/revoke", post(revoke))
        .route(
            "/.well-known/oauth-protected-resource",
            get(protected_resource),
        )
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(protected_resource),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(authorization_server),
        )
        .route("/.well-known/mcp.json", get(discovery))
}

fn canonical(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V6(address) => address
            .to_ipv4_mapped()
            .map(IpAddr::V4)
            .unwrap_or(IpAddr::V6(address)),
        address => address,
    }
}

fn single_header<'headers>(headers: &'headers HeaderMap, name: &str) -> Option<&'headers str> {
    let all = headers.get_all(name);
    let mut values = all.iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

fn forwarded_address(app: &App, address: IpAddr, headers: &HeaderMap) -> Option<IpAddr> {
    let proxies = app.config["oauth_trusted_proxy_ips"].as_array()?;
    let trusted = |candidate: IpAddr| {
        proxies
            .iter()
            .filter_map(Value::as_str)
            .filter_map(|ip| ip.parse::<IpAddr>().ok())
            .any(|ip| canonical(ip) == candidate)
    };
    if !trusted(address) {
        return None;
    }
    let configured = app.config["oauth_forwarded_ip_header"].as_str()?;
    let name = ["cf-connecting-ip", "x-real-ip", "x-forwarded-for"]
        .into_iter()
        .find(|name| name.eq_ignore_ascii_case(configured))?;
    let forwarded = single_header(headers, name)?;
    if name != "x-forwarded-for" {
        return forwarded.parse::<IpAddr>().ok().map(canonical);
    }
    for (index, hop) in forwarded.rsplit(',').enumerate() {
        if index >= 32 {
            return None;
        }
        let parsed = canonical(hop.trim_matches([' ', '\t']).parse::<IpAddr>().ok()?);
        if !trusted(parsed) {
            return Some(parsed);
        }
    }
    None
}

fn source_address(app: &App, peer: Peer, headers: &HeaderMap) -> Option<IpAddr> {
    let Extension(ConnectInfo(socket)) = peer?;
    let address = canonical(socket.ip());
    Some(forwarded_address(app, address, headers).unwrap_or(address))
}

fn admit(tx: &mut Tx<'_>, lane: Lane, address: Option<IpAddr>, timestamp: u64) -> Result<bool> {
    let window = timestamp / RATE_WINDOW_MS;
    let previous = tx
        .get("oauth:rate_window")?
        .and_then(|value| value.as_u64());
    if previous.is_none_or(|previous| previous < window) {
        for (key, _) in tx.scan(RATE_PREFIX)? {
            tx.del(&key)?;
        }
        tx.put("oauth:rate_window", &json!(window))?;
    }
    let address = address.map_or_else(|| "unknown".to_owned(), |address| address.to_string());
    let (label, per_ip, total) = lane.limits();
    let global_key = format!("{RATE_PREFIX}{label}:global");
    let peer_key = format!("{RATE_PREFIX}{label}:ip:{}", sha(&address));
    let global_count = tx
        .get(&global_key)?
        .and_then(|value| value.as_u64())
        .unwrap_or_default();
    let peer_count = tx
        .get(&peer_key)?
        .and_then(|value| value.as_u64())
        .unwrap_or_default();
    if peer_count >= per_ip || global_count >= total {
        return Ok(false);
    }
    tx.put(&global_key, &json!(global_count + 1))?;
    tx.put(&peer_key, &json!(peer_count + 1))?;
    Ok(true)
}

fn limited<Output>(
    app: &App,
    lane: Lane,
    address: Option<IpAddr>,
    operation: impl FnOnce(&mut Tx<'_>, u64) -> Result<Outcome<Output>>,
) -> Outcome<Output> {
    app.write(|tx| {
        let timestamp = now();
        if !admit(tx, lane, address, timestamp)? {
            return Ok(Err(Failure::RateLimited));
        }
        operation(tx, timestamp)
    })
    .map_err(|_| Failure::ServerError)?
}

fn media_type(headers: &HeaderMap, expected: &str) -> bool {
    let all = headers.get_all(header::CONTENT_TYPE);
    let mut values = all.iter();
    let valid = values
        .next()
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(';')
                .next()
                .is_some_and(|essence| essence.trim().eq_ignore_ascii_case(expected))
        });
    valid && values.next().is_none()
}

fn component(raw: &[u8]) -> Outcome<String> {
    let mut decoded = Vec::with_capacity(raw.len());
    let mut bytes = raw.iter().copied();
    while let Some(byte) = bytes.next() {
        match byte {
            b'%' => {
                let high = bytes
                    .next()
                    .and_then(|digit| char::from(digit).to_digit(16));
                let low = bytes
                    .next()
                    .and_then(|digit| char::from(digit).to_digit(16));
                let (Some(high), Some(low)) = (high, low) else {
                    return Err(Failure::InvalidRequest);
                };
                decoded.push(((high << 4) | low) as u8);
            }
            b'+' => decoded.push(b' '),
            byte => decoded.push(byte),
        }
    }
    let decoded = String::from_utf8(decoded).map_err(|_| Failure::InvalidRequest)?;
    if decoded.chars().any(char::is_control) {
        return Err(Failure::InvalidRequest);
    }
    Ok(decoded)
}

fn fields(source: &[u8]) -> Outcome<Fields> {
    let mut fields = Fields::new();
    if source.is_empty() {
        return Ok(fields);
    }
    for parameter in source.split(|byte| *byte == b'&') {
        let Some(index) = parameter.iter().position(|byte| *byte == b'=') else {
            return Err(Failure::InvalidRequest);
        };
        if fields.len() >= 32
            || index > 192
            || parameter.len() > 192 + 3 * grants::APPROVAL_FORM_LIMIT
        {
            return Err(Failure::InvalidRequest);
        }
        let name = component(&parameter[..index])?;
        if name.is_empty()
            || name.len() > 64
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
        {
            return Err(Failure::InvalidRequest);
        }
        let value = component(&parameter[index + 1..])?;
        let limit = if name == "approval_id" {
            grants::APPROVAL_FORM_LIMIT
        } else {
            4096
        };
        if value.len() > limit || fields.insert(name, value).is_some() {
            return Err(Failure::InvalidRequest);
        }
    }
    Ok(fields)
}

fn form(headers: &HeaderMap, body: &[u8]) -> Outcome<Fields> {
    if !media_type(headers, "application/x-www-form-urlencoded") {
        return Err(Failure::UnsupportedMediaType);
    }
    fields(body)
}

fn basic_credentials(headers: &HeaderMap) -> Outcome<Option<(String, String)>> {
    let all = headers.get_all(header::AUTHORIZATION);
    let mut values = all.iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(Failure::InvalidClient);
    }
    let value = value.to_str().map_err(|_| Failure::InvalidClient)?;
    let Some((scheme, encoded)) = value.split_once(' ') else {
        return Err(Failure::InvalidClient);
    };
    if !scheme.eq_ignore_ascii_case("Basic") || encoded.len() > 4096 {
        return Err(Failure::InvalidClient);
    }
    let decoded = STANDARD
        .decode(encoded)
        .map_err(|_| Failure::InvalidClient)?;
    let decoded = String::from_utf8(decoded).map_err(|_| Failure::InvalidClient)?;
    let Some((client_id, secret)) = decoded.split_once(':') else {
        return Err(Failure::InvalidClient);
    };
    Ok(Some((client_id.to_owned(), secret.to_owned())))
}

fn error(failure: Failure) -> Response {
    error_response(failure).0
}

fn error_response(failure: Failure) -> (Response, &'static str) {
    let (status, code, description) = match failure {
        Failure::InvalidRequest => (
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "请求缺少必填项或格式无效。",
        ),
        Failure::InvalidClientMetadata => (
            StatusCode::BAD_REQUEST,
            "invalid_client_metadata",
            "客户端注册信息无效。",
        ),
        Failure::InvalidRedirectUri => (
            StatusCode::BAD_REQUEST,
            "invalid_redirect_uri",
            "回调地址不符合要求或未登记。",
        ),
        Failure::InvalidClient => (
            StatusCode::UNAUTHORIZED,
            "invalid_client",
            "客户端未登记或认证失败。",
        ),
        Failure::InvalidScope => (
            StatusCode::BAD_REQUEST,
            "invalid_scope",
            "请求的权限范围无效或未获批准。",
        ),
        Failure::InvalidTarget => (
            StatusCode::BAD_REQUEST,
            "invalid_target",
            "请求的资源地址不匹配。",
        ),
        Failure::InvalidGrant
        | Failure::RefreshRace
        | Failure::RefreshReplay
        | Failure::RefreshExpired
        | Failure::RefreshRevoked => (
            StatusCode::BAD_REQUEST,
            "invalid_grant",
            "授权凭据无效、过期或已失效。",
        ),
        Failure::UnauthorizedClient => (
            StatusCode::BAD_REQUEST,
            "unauthorized_client",
            "客户端未登记此授权方式。",
        ),
        Failure::UnsupportedGrantType => (
            StatusCode::BAD_REQUEST,
            "unsupported_grant_type",
            "不支持此授权方式。",
        ),
        Failure::UnsupportedResponseType => (
            StatusCode::BAD_REQUEST,
            "unsupported_response_type",
            "只支持返回授权码。",
        ),
        Failure::AccessDenied => (
            StatusCode::FORBIDDEN,
            "access_denied",
            "审批未通过，请在本机检查审批码或重新签发。",
        ),
        Failure::UnsupportedMediaType => (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "invalid_request",
            "请求的内容类型不正确。",
        ),
        Failure::RateLimited => (
            StatusCode::TOO_MANY_REQUESTS,
            "temporarily_unavailable",
            "请求过于频繁，请稍后再试。",
        ),
        Failure::ServerError => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "server_error",
            "授权服务暂时无法处理请求。",
        ),
    };
    let error_description = match failure {
        Failure::InvalidRequest => "A required parameter is missing or malformed.",
        Failure::InvalidClientMetadata => "The client metadata is invalid.",
        Failure::InvalidRedirectUri => {
            "The redirect URI is not allowed or does not match registration."
        }
        Failure::InvalidClient => "Client authentication failed.",
        Failure::InvalidScope => "The requested scope is invalid or not authorized.",
        Failure::InvalidTarget => "The requested resource does not match the authorization.",
        Failure::InvalidGrant
        | Failure::RefreshRace
        | Failure::RefreshReplay
        | Failure::RefreshExpired
        | Failure::RefreshRevoked => "The grant is invalid, expired, or revoked.",
        Failure::UnauthorizedClient => "The client cannot use this grant type.",
        Failure::UnsupportedGrantType => "The requested grant type is not supported.",
        Failure::UnsupportedResponseType => "Only the code response type is supported.",
        Failure::AccessDenied => "The authorization request was denied.",
        Failure::UnsupportedMediaType => "The request content type is not supported.",
        Failure::RateLimited => "Too many requests. Try again later.",
        Failure::ServerError => "The authorization server could not process the request.",
    };
    let mut response = (
        status,
        Json(json!({
            "error": code, "error_description": error_description, "message": description,
        })),
    )
        .into_response();
    if matches!(failure, Failure::RateLimited) {
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("60"));
    }
    (response, code)
}

fn client_error(failure: Failure) -> Response {
    let (mut response, code) = error_response(failure);
    if matches!(failure, Failure::InvalidClient) {
        response.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_static("Basic realm=\"OAuth\""),
        );
    }
    let reason = match failure {
        Failure::RefreshRace => "refresh_race",
        Failure::RefreshReplay => "refresh_replay",
        Failure::RefreshExpired => "refresh_expired",
        Failure::RefreshRevoked => "refresh_revoked",
        Failure::UnsupportedMediaType => "unsupported_media_type",
        Failure::RateLimited => "rate_limited",
        _ => code,
    };
    response.extensions_mut().insert(TokenFailure {
        reason,
        error: code,
    });
    response
}

fn token_response(response: impl IntoResponse) -> Response {
    let mut response = response.into_response();
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

async fn register(State(app): State<App>, peer: Peer, headers: HeaderMap, body: Bytes) -> Response {
    let outcome = limited(
        &app,
        Lane::Register,
        source_address(&app, peer, &headers),
        |tx, timestamp| {
            if !media_type(&headers, "application/json") {
                return Ok(Err(Failure::UnsupportedMediaType));
            }
            clients::register(tx, &body, timestamp)
        },
    );
    match outcome {
        Ok(payload) => token_response((StatusCode::CREATED, Json(payload))),
        Err(failure) => error(failure),
    }
}

fn escape_html(input: &str) -> String {
    let mut escaped = String::new();
    for character in input.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            character => escaped.push(character),
        }
    }
    escaped
}

fn no_referrer(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    response
}

async fn authorize_page(
    State(app): State<App>,
    peer: Peer,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let outcome = limited(
        &app,
        Lane::Authorize,
        source_address(&app, peer, &headers),
        |tx, timestamp| {
            let fields = match fields(query.as_deref().unwrap_or_default().as_bytes()) {
                Ok(fields) => fields,
                Err(failure) => return Ok(Err(failure)),
            };
            grants::prepare(
                &app,
                tx,
                &fields,
                single_header(&headers, "host"),
                timestamp,
            )
        },
    );
    let page = match outcome {
        Ok(page) => page,
        Err(failure) => return no_referrer(error(failure)),
    };
    let client = escape_html(&page.client_name);
    let origin = escape_html(&page.redirect_origin);
    let approval = escape_html(&page.approval_id);
    let scopes = page.scopes.map_or_else(
        || "由本机签发审批码时授予的权限决定".to_owned(),
        |scopes| escape_html(&scopes.join("、")),
    );
    let mut response = no_referrer(Html(format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>SuperSwarm 授权审批</title></head>\
         <body><main><h1>SuperSwarm 授权审批</h1><p>客户端：<bdi>{client}</bdi></p><p>回调来源：<bdi dir=\"ltr\">{origin}</bdi></p>\
         <p>申请权限：{scopes}</p><p>请输入本机管理命令签发的一次性审批码。仅授予客户端、账号和审批码共同允许的权限。</p>\
         <form method=\"post\" action=\"/oauth/authorize\"><input type=\"hidden\" name=\"approval_id\" value=\"{approval}\">\
         <label>审批码 <input type=\"password\" name=\"otp\" autocomplete=\"off\" maxlength=\"43\" required></label>\
         <button type=\"submit\">同意授权</button></form></main></body></html>"
    )).into_response());
    let form_targets = if page.redirect_origin.starts_with("http://") {
        format!("{} https:", page.redirect_origin)
    } else {
        "https:".to_owned()
    };
    let Ok(policy) = HeaderValue::from_str(&format!(
        "default-src 'none'; form-action 'self' {form_targets}; frame-ancestors 'none'; base-uri 'none'"
    )) else {
        return no_referrer(error(Failure::InvalidRedirectUri));
    };
    response
        .headers_mut()
        .insert("content-security-policy", policy);
    response
        .headers_mut()
        .insert("referrer-policy", HeaderValue::from_static("strict-origin"));
    response
        .headers_mut()
        .insert("x-frame-options", HeaderValue::from_static("DENY"));
    response
}

async fn authorize_submit(
    State(app): State<App>,
    peer: Peer,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let outcome = limited(
        &app,
        Lane::Authorize,
        source_address(&app, peer, &headers),
        |tx, timestamp| {
            let fields = match form(&headers, &body) {
                Ok(fields) => fields,
                Err(failure) => return Ok(Err(failure)),
            };
            grants::approve(
                &app,
                tx,
                &fields,
                single_header(&headers, "host"),
                timestamp,
            )
        },
    );
    let location = match outcome {
        Ok(location) => location,
        Err(failure) => return no_referrer(error(failure)),
    };
    let Ok(location) = HeaderValue::from_str(&location) else {
        return no_referrer(error(Failure::ServerError));
    };
    let mut response = no_referrer(StatusCode::SEE_OTHER.into_response());
    response.headers_mut().insert(header::LOCATION, location);
    response
}

fn client_operation<Output>(
    app: &App,
    lane: Lane,
    peer: Peer,
    headers: &HeaderMap,
    body: &[u8],
    operation: impl FnOnce(&mut Tx<'_>, &clients::Client, &Fields, u64) -> Result<Outcome<Output>>,
) -> Outcome<Output> {
    limited(
        app,
        lane,
        source_address(app, peer, headers),
        |tx, timestamp| {
            let fields = match form(headers, body) {
                Ok(fields) => fields,
                Err(failure) => return Ok(Err(failure)),
            };
            let credentials = match basic_credentials(headers) {
                Ok(credentials) => credentials,
                Err(failure) => return Ok(Err(failure)),
            };
            let basic = credentials
                .as_ref()
                .map(|(client_id, secret)| (client_id.as_str(), secret.as_str()));
            let client = match clients::authenticated_client(tx, &fields, basic)? {
                Ok(client) => client,
                Err(failure) => return Ok(Err(failure)),
            };
            operation(tx, &client, &fields, timestamp)
        },
    )
}

async fn token(State(app): State<App>, peer: Peer, headers: HeaderMap, body: Bytes) -> Response {
    match client_operation(&app, Lane::Token, peer, &headers, &body, grants::exchange) {
        Ok(payload) => token_response(Json(payload)),
        Err(failure) => client_error(failure),
    }
}

async fn revoke(State(app): State<App>, peer: Peer, headers: HeaderMap, body: Bytes) -> Response {
    match client_operation(&app, Lane::Revoke, peer, &headers, &body, grants::revoke) {
        Ok(()) => StatusCode::OK.into_response(),
        Err(failure) => client_error(failure),
    }
}

fn metadata(app: &App, headers: &HeaderMap, payload: impl FnOnce(&str) -> Value) -> Response {
    match app.read(|tx| {
        let ingress = clients::ingress_urls(app, tx)?;
        let base = clients::selected_ingress(&ingress, single_header(headers, "host"))?;
        Ok(payload(base))
    }) {
        Ok(value) => Json(value).into_response(),
        Err(_) => error(Failure::ServerError),
    }
}

async fn protected_resource(State(app): State<App>, headers: HeaderMap) -> Response {
    metadata(&app, &headers, clients::resource_metadata)
}

async fn authorization_server(State(app): State<App>, headers: HeaderMap) -> Response {
    metadata(&app, &headers, clients::authorization_metadata)
}

async fn discovery(State(app): State<App>, headers: HeaderMap) -> Response {
    metadata(&app, &headers, |base| {
        let mut resource = clients::resource_metadata(base);
        resource["mcp_endpoint"] = json!(format!("{base}/mcp"));
        resource["transport"] = json!("streamable-http");
        resource
    })
}
