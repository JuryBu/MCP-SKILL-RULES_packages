use crate::{
    App, auth, events, lifecycle, local, notice, platform, rpc, runner, token, uid, workspace,
};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    env, fs,
    io::Write,
    net::Ipv4Addr,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    time::{sleep, timeout},
};

mod auth_audit;
mod diagnostics;
mod panel;
mod stdio;

const LOCAL_MAX: usize = 4 * 1024 * 1024;
const PUBLIC_MAX: usize = 512 * 1024;

#[derive(Clone)]
struct Limits {
    counters: Arc<Mutex<HashMap<String, (u64, u64)>>>,
    per_minute: u64,
}

impl Limits {
    fn admitted(&self, principal: &Value) -> bool {
        let epoch = crate::now() / 60_000;
        let Ok(mut counters) = self.counters.lock() else {
            return false;
        };
        counters.retain(|_, (minute, _)| *minute == epoch);
        let key = principal["principal_id"].as_str().unwrap_or_default();
        let counter = counters.entry(key.into()).or_insert((epoch, 0));
        counter.1 += 1;
        counter.1 <= self.per_minute
    }
}

fn common_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    if let Ok(request_id) = HeaderValue::from_str(&uid("req_")) {
        headers.insert("x-request-id", request_id);
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers
        .entry("referrer-policy")
        .or_insert(HeaderValue::from_static("no-referrer"));
    response
}

fn cors(mut response: Response, origin: Option<HeaderValue>) -> Response {
    if let Some(value) = origin {
        let headers = response.headers_mut();
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
        headers.insert(header::VARY, HeaderValue::from_static("Origin"));
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, POST, OPTIONS"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(
                "Authorization, Content-Type, X-API-Key, MCP-Protocol-Version, MCP-Session-Id",
            ),
        );
        headers.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static("WWW-Authenticate, Retry-After, X-Request-Id"),
        );
    }
    common_headers(response)
}

fn valid_browser_origin(source: &str) -> bool {
    let Ok(url) = url::Url::parse(source) else {
        return false;
    };
    let permitted = url.scheme() == "https"
        || (url.scheme() == "http"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")));
    permitted
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.origin().ascii_serialization() == source
}

async fn envelope(State(app): State<App>, request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let is_mcp = path == "/mcp" || path.starts_with("/mcp/");
    let capability = path.starts_with("/mcp/") && app.config["allow_capability_urls"] == true;
    let discover = path.starts_with("/oauth/") || path.starts_with("/.well-known/");
    if path.contains('%')
        || (!is_mcp && !discover && !path.starts_with("/runner/v1/"))
        || (path.starts_with("/mcp/") && !capability)
    {
        return common_headers(StatusCode::NOT_FOUND.into_response());
    }
    if request.headers().get_all(header::ORIGIN).iter().count() > 1 {
        return common_headers(StatusCode::FORBIDDEN.into_response());
    }
    let preflight = request.method() == Method::OPTIONS && (is_mcp || discover);
    if path == "/oauth/authorize" && request.method() == Method::GET {
        return common_headers(next.run(request).await);
    }
    let allow_discovery = preflight
        || path.starts_with("/.well-known/")
        || matches!(path, "/oauth/register" | "/oauth/token" | "/oauth/revoke");
    let origin = request.headers().get(header::ORIGIN).cloned();
    if let Some(ref header) = origin {
        let permitted = header
            .to_str()
            .ok()
            .filter(|origin| valid_browser_origin(origin))
            .is_some_and(|source| {
                allow_discovery
                    || app
                        .ingress()
                        .unwrap_or_default()
                        .iter()
                        .any(|base| source == base)
                    || (is_mcp
                        && app.config["allowed_origins"]
                            .as_array()
                            .is_some_and(|allowed| allowed.iter().any(|item| item == source)))
            });
        if !permitted {
            return common_headers(StatusCode::FORBIDDEN.into_response());
        }
    }
    if preflight {
        return cors(StatusCode::NO_CONTENT.into_response(), origin);
    }
    if request.method() != Method::POST {
        return cors(next.run(request).await, origin);
    }
    let (mut parts, body) = request.into_parts();
    let (trace, body) = if is_mcp {
        let (timing, body) = crate::sampling::timing::Exchange::start(&app.sample_clock, body);
        (Some(timing), body)
    } else {
        (None, body)
    };
    let buffered = match bounded(body, PUBLIC_MAX).await {
        Ok(bytes) => bytes,
        Err(status) => return cors(status.into_response(), origin),
    };
    if let Some(trace) = trace {
        parts.extensions.insert(trace.received());
    }
    cors(
        next.run(Request::from_parts(parts, Body::from(buffered)))
            .await,
        origin,
    )
}

async fn bounded(body: Body, limit: usize) -> std::result::Result<axum::body::Bytes, StatusCode> {
    timeout(Duration::from_secs(15), to_bytes(body, limit))
        .await
        .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
}

fn unauthorized(app: &App, headers: &HeaderMap, failure: auth::AccessFailure) -> Response {
    let mut response = StatusCode::UNAUTHORIZED.into_response();
    response.extensions_mut().insert(failure);
    let urls = app.ingress().unwrap_or_default();
    let host = headers
        .get(header::HOST)
        .and_then(|item| item.to_str().ok())
        .unwrap_or("");
    let origin = urls
        .iter()
        .find(|value| {
            value
                .strip_prefix("https://")
                .is_some_and(|candidate| candidate.eq_ignore_ascii_case(host))
        })
        .or_else(|| urls.first())
        .map(String::as_str)
        .unwrap_or_default();
    let challenge =
        format!("Bearer resource_metadata=\"{origin}/.well-known/oauth-protected-resource\"");
    if let Ok(value) = HeaderValue::from_str(&challenge) {
        response
            .headers_mut()
            .insert(header::WWW_AUTHENTICATE, value);
    }
    response
}

async fn mcp(
    State(app): State<App>,
    axum::Extension(limits): axum::Extension<Limits>,
    request: Request,
) -> Response {
    let headers = request.headers();
    let credential = request
        .uri()
        .path()
        .strip_prefix("/mcp/")
        .or_else(|| bearer(headers))
        .or_else(|| headers.get("x-api-key")?.to_str().ok());
    let authentication = match credential {
        Some(value) => auth::authenticate(&app, value).map_err(|error| {
            error
                .downcast_ref::<auth::AccessFailure>()
                .copied()
                .unwrap_or(auth::AccessFailure::InternalError)
        }),
        None if headers.contains_key(header::AUTHORIZATION)
            || headers.contains_key("x-api-key") =>
        {
            Err(auth::AccessFailure::InvalidCredential)
        }
        None => Err(auth::AccessFailure::MissingCredential),
    };
    let principal = match authentication {
        Ok(principal) => principal,
        Err(failure) => return unauthorized(&app, headers, failure),
    };
    if !limits.admitted(&principal) {
        return (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "60")]).into_response();
    }
    if !headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|mime| mime.split(';').next())
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"))
    {
        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
    }
    let observed = request.extensions().get::<diagnostics::Enabled>().is_some();
    let trace = request
        .extensions()
        .get::<crate::sampling::timing::Exchange>()
        .cloned();
    let body = match bounded(request.into_body(), PUBLIC_MAX).await {
        Ok(body) => body,
        Err(status) => return status.into_response(),
    };
    process_http(&app, Some(&principal), &body, observed, trace).await
}

async fn process_http(
    app: &App,
    principal: Option<&Value>,
    body: &[u8],
    observed: bool,
    trace: Option<crate::sampling::timing::Exchange>,
) -> Response {
    let reply = rpc::process_http(app, principal, body, trace.clone()).await;
    let trace = trace.filter(|exchange| exchange.accepts(reply.as_ref()));
    let summary = observed.then(|| diagnostics::summary(body, reply.as_ref()));
    let mut response = match reply {
        Some(result) => Json(result).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    };
    if let Some(summary) = summary {
        response.extensions_mut().insert(summary);
    }
    match trace {
        Some(trace) => trace.observe_response(response),
        None => response,
    }
}

pub fn public(app: App) -> Router {
    let limits = Limits {
        counters: Default::default(),
        per_minute: app.config["requests_per_minute"].as_u64().unwrap_or(1800),
    };
    let router = Router::new()
        .route("/mcp", post(mcp))
        .route("/mcp/{token}", post(mcp))
        .layer(axum::Extension(limits))
        .merge(auth::router())
        .merge(runner::router())
        .layer(middleware::from_fn_with_state(app.clone(), envelope))
        .layer(middleware::from_fn(auth_audit::observe))
        .with_state(app);
    if env::var("SUPERSWARM_RPC_DIAGNOSTICS").as_deref() == Ok("1") {
        router.layer(middleware::from_fn(diagnostics::observe))
    } else {
        router
    }
}

async fn private_access(State(key): State<String>, request: Request, next: Next) -> Response {
    if request.headers().contains_key(header::ORIGIN)
        || !bool::from(
            bearer(request.headers())
                .unwrap_or_default()
                .as_bytes()
                .ct_eq(key.as_bytes()),
        )
    {
        return common_headers(StatusCode::UNAUTHORIZED.into_response());
    }
    common_headers(next.run(request).await)
}

async fn local_rpc(State(app): State<App>, request: Request) -> Response {
    match bounded(request.into_body(), LOCAL_MAX).await {
        Ok(bytes) => process_http(&app, None, &bytes, false, None).await,
        Err(status) => status.into_response(),
    }
}

async fn status(State(app): State<App>) -> Response {
    match tokio::task::spawn_blocking(move || local::pool_status(&app)).await {
        Ok(Ok(value)) => Json(value).into_response(),
        _ => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

#[derive(serde::Deserialize)]
struct DotDiagQuery {
    hours: Option<u64>,
    limit: Option<usize>,
}

async fn dot_diagnostics(
    State(app): State<App>,
    axum::extract::Query(query): axum::extract::Query<DotDiagQuery>,
) -> Response {
    let hours = query.hours.unwrap_or(24);
    let limit = query.limit.unwrap_or(80);
    match tokio::task::spawn_blocking(move || app.dot_diag.report(&app, hours, limit)).await {
        Ok(Ok(value)) => Json(value).into_response(),
        _ => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

pub fn private(app: App, key: String) -> Router {
    Router::new()
        .merge(crate::sampling::control::router())
        .route("/v1/mcp", post(local_rpc))
        .route("/v1/status", get(status))
        .route("/v1/dot-diagnostics", get(dot_diagnostics))
        .route(
            "/v1/health",
            get(|| async { Json(json!({"ok":true,"version":env!("CARGO_PKG_VERSION")})) }),
        )
        .layer(middleware::from_fn_with_state(key, private_access))
        .with_state(app)
}

async fn maintenance(app: App) {
    loop {
        let worker = app.clone();
        let result = tokio::task::spawn_blocking(move || -> Result<()> {
            lifecycle::maintain(&worker)?;
            crate::sampling::flush(&worker)?;
            Ok(())
        })
        .await;
        if !matches!(result, Ok(Ok(()))) {
            eprintln!("任务复查未完成，将在下一轮重试。");
        }
        sleep(Duration::from_secs(2)).await;
    }
}

async fn clean_workspaces(app: App) {
    loop {
        sleep(Duration::from_secs(600)).await;
        let worker = app.clone();
        let result = tokio::task::spawn_blocking(move || workspace::sweep(&worker)).await;
        if !matches!(result, Ok(Ok(()))) {
            eprintln!("工作区清理未完成，将在下一轮复查。");
        }
    }
}

async fn deliveries(app: App, notify: bool) {
    loop {
        let result = if notify {
            notice::pump(&app).await
        } else {
            events::pump(&app).await
        };
        if result.is_err() {
            eprintln!(
                "{}暂未完成，将按原记录复核。",
                if notify {
                    "完成通知"
                } else {
                    "任务事件"
                }
            );
        }
        sleep(Duration::from_millis(750)).await;
    }
}

fn port(config: &Value, name: &str, default: u16) -> Result<u16> {
    match config.get(name) {
        Some(value) => Ok(u16::try_from(value.as_u64().context("INVALID_PORT")?)?),
        None => Ok(default),
    }
}

async fn publish_control(mut saved: tempfile::NamedTempFile, marker: &Path) -> Result<()> {
    for delay in [4, 8, 16, 32, 64, 128, 256] {
        match saved.persist(marker) {
            Ok(_) => return Ok(()),
            Err(error)
                if cfg!(windows) && matches!(error.error.raw_os_error(), Some(5 | 32 | 33)) =>
            {
                saved = error.file;
                sleep(Duration::from_millis(delay)).await;
            }
            Err(error) => return Err(error.error).context("CONTROL_PUBLISH_FAILED"),
        }
    }
    saved
        .persist(marker)
        .map_err(|error| error.error)
        .context("CONTROL_PUBLISH_FAILED")?;
    Ok(())
}

#[cfg(all(test, windows))]
#[tokio::test]
async fn control_replacement_tolerates_a_brief_windows_reader() -> Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    let root = tempfile::tempdir()?;
    let marker = root.path().join("control.json");
    fs::write(&marker, b"previous")?;
    let reader = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(&marker)?;
    let mut saved = tempfile::NamedTempFile::new_in(root.path())?;
    saved.write_all(b"current")?;
    let failure = saved
        .persist(&marker)
        .expect_err("持有拒绝删除的句柄时不应成功替换");
    assert!(matches!(failure.error.raw_os_error(), Some(5 | 32 | 33)));
    let release = async {
        sleep(Duration::from_millis(30)).await;
        drop(reader);
    };
    let (published, ()) = tokio::join!(publish_control(failure.file, &marker), release);
    published?;
    assert_eq!(fs::read(&marker)?, b"current");
    Ok(())
}

async fn serve(app: App) -> Result<()> {
    let external = TcpListener::bind((
        Ipv4Addr::LOCALHOST,
        port(&app.config, "gateway_port", 18790)?,
    ))
    .await?;
    let management =
        TcpListener::bind((Ipv4Addr::LOCALHOST, port(&app.config, "control_port", 0)?)).await?;
    let key = token();
    let address = management.local_addr()?;
    let endpoint = json!({"port":address.port(),"gateway_port":external.local_addr()?.port(),"secret":platform::seal(&app,key.as_bytes())?});
    let marker = app.root().join("state/control.json");
    let mut saved = tempfile::NamedTempFile::new_in(app.root().join("state"))?;
    saved.write_all(serde_json::to_vec(&endpoint)?.as_slice())?;
    saved.as_file().sync_all()?;
    publish_control(saved, &marker).await?;
    let panel = panel::router(app.clone(), address.port(), &key);
    let private = private(app.clone(), key).merge(panel);
    let public = public(app.clone());
    tokio::spawn(maintenance(app.clone()));
    tokio::spawn(clean_workspaces(app.clone()));
    tokio::spawn(deliveries(app.clone(), false));
    tokio::spawn(deliveries(app.clone(), true));
    eprintln!(
        "本机服务已就绪，网关端口 {}，管理端口 {}。",
        external.local_addr()?.port(),
        address.port()
    );
    let result = tokio::select! {
        result=axum::serve(external,public.into_make_service_with_connect_info::<std::net::SocketAddr>())=>result,
        result=axum::serve(management,private)=>result,
        result=tokio::signal::ctrl_c()=>result,
    };
    let flush_at = crate::now();
    let dirty_polls = app.dot_polls.dirty_snapshot(flush_at, true);
    let dirty_diag = app.dot_diag.dirty_snapshot(flush_at, true);
    if !dirty_polls.is_empty() || dirty_diag.is_some() {
        let _ = app.write(|tx| {
            if !dirty_polls.is_empty() {
                let _ = app.dot_polls.write_dirty_in_tx(tx, &dirty_polls, flush_at)?;
            }
            if let Some((_, ref slots, ref evs)) = dirty_diag {
                lifecycle::doorbell::DotDiagnostics::write_snapshot_in_tx(tx, slots, evs)?;
            }
            Ok(())
        });
    }
    let _ = fs::remove_file(marker);
    Ok(result?)
}

fn data_root() -> Result<PathBuf> {
    if let Some(root) = env::var_os("SUPERSWARM_DATA_ROOT") {
        let path = PathBuf::from(root);
        ensure!(path.is_absolute(), "运行目录须为绝对路径。");
        return Ok(path);
    }
    let home = env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .context("请配置运行目录。")?;
    Ok(PathBuf::from(home)
        .join(".codex-toolkit")
        .join("superswarm"))
}

fn read_config(root: &Path) -> Result<Value> {
    let file = root.join("config.toml");
    if !file.try_exists()? {
        return Ok(json!({}));
    }
    let source = fs::read_to_string(file)?;
    let parsed = toml::from_str::<toml::Value>(&source)
        .map_err(|_| anyhow::anyhow!("请检查 config.toml 语法。"))?;
    Ok(serde_json::to_value(parsed)?)
}

async fn forward(
    client: &reqwest::Client,
    control: &stdio::control::ControlCache,
    body: Vec<u8>,
) -> Result<Option<Value>> {
    let endpoint = control.endpoint().await?;
    let used = Arc::downgrade(&endpoint);
    let port = endpoint.port;
    let secret = zeroize::Zeroizing::new(format!("Bearer {}", endpoint.secret.as_str()));
    let mut authorization = HeaderValue::from_str(&secret)?;
    authorization.set_sensitive(true);
    drop(secret);
    drop(endpoint);
    let response = match client
        .post(format!("http://127.0.0.1:{port}/v1/mcp"))
        .header(header::AUTHORIZATION, authorization)
        .header(header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            control.invalidate(&used).await;
            let not_sent = error.is_connect() || error.is_builder();
            let error = anyhow::Error::new(error);
            return Err(if not_sent {
                error
            } else {
                error.context(stdio::UnconfirmedForward)
            });
        }
    };
    let status = response.status();
    if status == StatusCode::UNAUTHORIZED {
        control.invalidate(&used).await;
    }
    let response = match response.error_for_status() {
        Ok(response) => response,
        Err(error) => {
            let error = anyhow::Error::new(error);
            return Err(if status.is_server_error() {
                error.context(stdio::UnconfirmedForward)
            } else {
                error
            });
        }
    };
    if status == StatusCode::ACCEPTED {
        return Ok(None);
    }
    match response.bytes().await {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|error| anyhow::Error::new(error).context(stdio::UnconfirmedForward)),
        Err(error) => {
            control.invalidate(&used).await;
            Err(anyhow::Error::new(error).context(stdio::UnconfirmedForward))
        }
    }
}

pub fn entry() -> Result<()> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let cmd = args.first().map(String::as_str).unwrap_or("stdio");
    if matches!(cmd, "help" | "--help" | "-h") {
        println!(
            "superswarm-core serve | stdio | panel | run-in-job -- <程序> [参数] | secret-export | secret-import | archive-task <任务号> | restore-task <任务号>"
        );
        return Ok(());
    }
    if cmd == "run-in-job" {
        std::process::exit(platform::cli(Path::new(""), &args)?);
    }
    if cmd == "panel" && args.len() != 1 {
        println!(
            "用法：superswarm-core panel\n请在服务使用的同一数据目录运行，查看本机面板地址和两分钟内有效的一次性查看码。"
        );
        return Ok(());
    }
    let root = data_root()?;
    if cmd == "panel" {
        return panel::ticket(&root);
    }
    if matches!(cmd, "archive-task" | "restore-task") {
        ensure!(
            args.len() == 2 && root.join("state/ledger.redb").is_file(),
            "请在原运行目录指定一个已完成的任务号。"
        );
        return crate::archive::relocate(
            &App::open(&root, read_config(&root)?)?,
            &args[1],
            cmd == "archive-task",
        );
    }
    if matches!(cmd, "secret-import" | "secret-export") {
        std::process::exit(platform::cli(&root, &args)?);
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .max_blocking_threads(64)
        .enable_all()
        .build()?;
    match cmd {
        "serve" => runtime.block_on(serve(App::open(&root, read_config(&root)?)?)),
        "stdio" => runtime.block_on(stdio::run(&root)),
        _ => bail!("未知子命令，请运行 superswarm-core --help"),
    }
}
