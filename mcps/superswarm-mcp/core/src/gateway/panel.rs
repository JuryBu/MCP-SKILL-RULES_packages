use super::{bounded, common_headers, port};
use crate::{App, local, now, platform, sha, text, token};
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{Html, IntoResponse, Redirect, Response},
    routing::{get, post},
};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::Value;
use sha2::Sha256;
use std::{
    collections::{HashMap, VecDeque},
    fs,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;

#[cfg(test)]
mod tests;

const CODE_TTL: u64 = 120;
const SESSION_TTL: u64 = 8 * 3600;
const MAX_FAILURES: usize = 20;
const FAILURE_WINDOW: Duration = Duration::from_secs(60);

#[derive(Default)]
struct Access {
    used: HashMap<String, Instant>,
    sessions: HashMap<String, Instant>,
    failures: VecDeque<Instant>,
}

struct Panel {
    app: App,
    host: String,
    signing_key: String,
    access: Mutex<Access>,
    reads: Arc<Semaphore>,
}

fn signing_key(key: &str) -> String {
    sha(format!("superswarm:panel:v1:{key}"))
}

fn sign(key: &str, payload: &str) -> Result<String> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes())
        .map_err(|_| anyhow::anyhow!("无法签发查看码"))?;
    mac.update(payload.as_bytes());
    Ok(hex::encode(&mac.finalize().into_bytes()[..12]))
}

fn issue(key: &str, seconds: u64) -> Result<String> {
    let payload = format!("{seconds:08x}{:08x}", rand::random::<u32>());
    Ok(format!("{payload}{}", sign(key, &payload)?))
}

pub(super) fn ticket(root: &Path) -> Result<()> {
    let raw = fs::read(root.join("state/control.json"))
        .context("找不到本机服务，请先运行 superswarm-core serve")?;
    let endpoint: Value = serde_json::from_slice(&raw)?;
    let port = port(&endpoint, "port", 0)?;
    ensure!(port != 0, "INVALID_PORT");
    let key = platform::read_control_key(root, text(&endpoint, "secret")?)?;
    let code = issue(&signing_key(&key), now() / 1000)?;
    println!("只读面板：http://127.0.0.1:{port}/ui/\n一次性查看码（两分钟内有效）：{code}");
    Ok(())
}

fn cookie_name(proof: &str) -> String {
    format!("swarm_view_{}", &sha(proof)[..16])
}

impl Access {
    fn retry_after(&mut self, instant: Instant) -> Option<u64> {
        while self
            .failures
            .front()
            .is_some_and(|first| instant.saturating_duration_since(*first) >= FAILURE_WINDOW)
        {
            self.failures.pop_front();
        }
        if self.failures.len() < MAX_FAILURES {
            return None;
        }
        Some(
            FAILURE_WINDOW.as_secs()
                - instant
                    .saturating_duration_since(*self.failures.front()?)
                    .as_secs(),
        )
    }

    fn unlock(
        &mut self,
        key: &str,
        code: &str,
        proof: &str,
        stamp: u64,
        instant: Instant,
    ) -> Option<String> {
        if code.len() != 40 || !code.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        let issued = u64::from_str_radix(&code[..8], 16).ok()?;
        if issued > stamp
            || stamp - issued >= CODE_TTL
            || !bool::from(
                sign(key, &code[..16])
                    .ok()?
                    .as_bytes()
                    .ct_eq(&code.as_bytes()[16..]),
            )
        {
            return None;
        }
        self.used.retain(|_, until| *until > instant);
        self.sessions.retain(|_, until| *until > instant);
        let digest = sha(code);
        if self.used.contains_key(&digest) || self.used.len() >= 256 {
            return None;
        }
        if self.sessions.len() >= 128 {
            let oldest = self
                .sessions
                .iter()
                .min_by_key(|(_, until)| **until)?
                .0
                .clone();
            self.sessions.remove(&oldest);
        }
        self.used
            .insert(digest, instant + Duration::from_secs(CODE_TTL));
        let session = token();
        self.sessions.insert(
            sha(format!("{proof}:{session}")),
            instant + Duration::from_secs(SESSION_TTL),
        );
        Some(format!(
            "{}={session}; Path=/ui/; Max-Age={SESSION_TTL}; HttpOnly; SameSite=Strict",
            cookie_name(proof)
        ))
    }

    fn allows(&self, headers: &HeaderMap, proof: &str, instant: Instant) -> bool {
        let name = cookie_name(proof);
        headers
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(';'))
            .filter_map(|pair| pair.trim().split_once('='))
            .any(|(field, value)| {
                field == name
                    && self
                        .sessions
                        .get(&sha(format!("{proof}:{value}")))
                        .is_some_and(|until| *until > instant)
            })
    }
}

fn proof(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-swarm-view")?
        .to_str()
        .ok()
        .filter(|value| value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

async fn guard(State(panel): State<Arc<Panel>>, request: Request, next: Next) -> Response {
    let headers = request.headers();
    let origin = format!("http://{}", panel.host);
    if headers.get_all(header::HOST).iter().count() != 1
        || headers
            .get(header::HOST)
            .is_none_or(|host| host != panel.host.as_str())
        || headers
            .get_all(header::ORIGIN)
            .iter()
            .any(|source| source != origin.as_str())
        || headers
            .get("sec-fetch-site")
            .is_some_and(|site| site != "same-origin" && site != "none")
        || (request.method() == Method::POST
            && (!headers.contains_key(header::ORIGIN) || proof(headers).is_none()))
    {
        return common_headers(StatusCode::FORBIDDEN.into_response());
    }
    let mut response = common_headers(next.run(request).await);
    response.headers_mut().insert("content-security-policy", HeaderValue::from_static(
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"));
    response.headers_mut().insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    response
}

async fn unlock(State(panel): State<Arc<Panel>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let Ok(bytes) = bounded(body, 64).await else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Ok(mut access) = panel.access.lock() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let instant = Instant::now();
    if let Some(delay) = access.retry_after(instant) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, delay.to_string())],
        )
            .into_response();
    }
    let code = std::str::from_utf8(&bytes).unwrap_or_default();
    let Some(proof) = proof(&parts.headers) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    match access.unlock(&panel.signing_key, code, proof, now() / 1000, instant) {
        Some(cookie) => ([(header::SET_COOKIE, cookie)], StatusCode::NO_CONTENT).into_response(),
        None => {
            access.failures.push_back(instant);
            StatusCode::UNAUTHORIZED.into_response()
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Filter {
    period: String,
    provider: String,
    page: usize,
    #[serde(default)]
    live: bool,
}

async fn snapshot(State(panel): State<Arc<Panel>>, uri: Uri, headers: HeaderMap) -> Response {
    if !proof(&headers).is_some_and(|proof| {
        panel
            .access
            .lock()
            .is_ok_and(|access| access.allows(&headers, proof, Instant::now()))
    }) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Ok(filter) = serde_urlencoded::from_str::<Filter>(uri.query().unwrap_or_default()) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if !matches!(filter.period.as_str(), "day" | "week" | "month" | "all")
        || !matches!(filter.provider.as_str(), "all" | "dot" | "gemini_web")
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Ok(permit) = panel.reads.clone().try_acquire_owned() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        local::dashboard::snapshot(
            &panel.app,
            &filter.period,
            filter.page,
            &filter.provider,
            filter.live,
        )
        .map(|data| Json(data).into_response())
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_else(|| StatusCode::SERVICE_UNAVAILABLE.into_response())
}

pub(super) fn router(app: App, port: u16, key: &str) -> Router {
    let state = Arc::new(Panel {
        app,
        host: format!("127.0.0.1:{port}"),
        signing_key: signing_key(key),
        access: Mutex::default(),
        reads: Arc::new(Semaphore::new(2)),
    });
    Router::new()
        .route("/ui", get(|| async { Redirect::to("/ui/") }))
        .route(
            "/ui/",
            get(|| async { Html(include_str!("panel/index.html")) }),
        )
        .route(
            "/ui/style.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("panel/style.css"),
                )
            }),
        )
        .route(
            "/ui/app.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    include_str!("panel/app.js"),
                )
            }),
        )
        .route("/ui/unlock", post(unlock))
        .route("/ui/snapshot", post(snapshot))
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state)
}
