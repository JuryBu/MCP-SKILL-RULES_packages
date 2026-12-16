use super::*;
use axum::body::{Body, to_bytes};
use tower::ServiceExt;

mod usage;

const HOST: &str = "127.0.0.1:18912";
const ORIGIN: &str = "http://127.0.0.1:18912";
const DATA: &str = "/ui/snapshot?period=all&provider=all&page=0";

fn request(
    path: &str,
    cookie: &str,
    host: &str,
    origin: &str,
    proof: &str,
    body: String,
) -> Result<Request> {
    Ok(Request::post(path)
        .header(header::HOST, host)
        .header(header::ORIGIN, origin)
        .header(header::COOKIE, cookie)
        .header("x-swarm-view", proof)
        .body(Body::from(body))?)
}

#[tokio::test]
async fn view_is_loopback_only_and_never_authorizes_control() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let key = token();
    let sample = crate::uid("");
    let proof = sample.as_str();
    let other = crate::uid("");
    let gateway = super::super::public(app.clone());
    let local = super::super::private(app.clone(), key.clone()).merge(router(app, 18912, &key));
    for path in [
        "/ui",
        "/ui/",
        "/ui/style.css",
        "/ui/app.js",
        "/ui/unlock",
        DATA,
    ] {
        let remote = request(path, "", HOST, ORIGIN, proof, String::new())?;
        assert_eq!(
            gateway.clone().oneshot(remote).await?.status(),
            StatusCode::NOT_FOUND
        );
    }
    let code = issue(&signing_key(&key), now() / 1000)?;
    for (host, origin) in [
        ("localhost", ORIGIN),
        (HOST, "null"),
        (HOST, "https://other.example.com"),
    ] {
        let attempt = request("/ui/unlock", "", host, origin, proof, code.clone())?;
        assert_eq!(
            local.clone().oneshot(attempt).await?.status(),
            StatusCode::FORBIDDEN
        );
    }
    let attempt = || request("/ui/unlock", "", HOST, ORIGIN, proof, code.clone());
    let (first, second) = tokio::join!(
        local.clone().oneshot(attempt()?),
        local.clone().oneshot(attempt()?)
    );
    let mut replies = [first?, second?];
    replies.sort_by_key(Response::status);
    assert_eq!(replies[0].status(), StatusCode::NO_CONTENT);
    assert_eq!(replies[1].status(), StatusCode::UNAUTHORIZED);
    let set = replies[0].headers()[header::SET_COOKIE].to_str()?;
    assert!(set.contains("HttpOnly") && set.contains("SameSite=Strict") && !set.contains(&key));
    let cookie = set.split(';').next().context("cookie")?;
    for (path, pair, proof) in [
        (DATA, "", proof),
        (DATA, cookie, ""),
        (DATA, cookie, other.as_str()),
        ("/v1/mcp", cookie, proof),
    ] {
        let mut call = request(path, pair, HOST, ORIGIN, proof, String::new())?;
        if path.starts_with("/v1") {
            call.headers_mut().remove(header::ORIGIN);
        }
        assert!(
            local
                .clone()
                .oneshot(call)
                .await?
                .status()
                .is_client_error()
        );
    }
    let response = local
        .oneshot(request(DATA, cookie, HOST, ORIGIN, proof, String::new())?)
        .await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let body = String::from_utf8(to_bytes(response.into_body(), 65536).await?.to_vec())?;
    for sensitive in [&key, &code, "gateway.example.com", cookie, proof] {
        assert!(!body.contains(sensitive));
    }
    assert_eq!(serde_json::from_str::<Value>(&body)?["history"]["total"], 0);
    Ok(())
}

#[test]
fn code_and_access_expire_independently() -> Result<()> {
    let mut access = Access::default();
    let sample = crate::uid("");
    let proof = sample.as_str();
    let key = signing_key(&token());
    let code = issue(&key, 1000)?;
    let instant = Instant::now();
    assert!(
        access
            .unlock(&key, &code, proof, 1000 + CODE_TTL, instant)
            .is_none()
    );
    let cookie = access
        .unlock(&key, &code, proof, 1001, instant)
        .context("grant")?;
    let call = request(DATA, &cookie, HOST, ORIGIN, proof, String::new())?;
    assert!(access.allows(
        call.headers(),
        proof,
        instant + Duration::from_secs(CODE_TTL)
    ));
    assert!(!access.allows(
        call.headers(),
        proof,
        instant + Duration::from_secs(SESSION_TTL)
    ));
    for index in 1..=128 {
        let time = instant + Duration::from_secs(index);
        let next_code = issue(&key, 1001 + index)?;
        access
            .unlock(&key, &next_code, proof, 1001 + index, time)
            .context("rotate")?;
    }
    assert_eq!(access.sessions.len(), 128);
    assert!(!access.allows(call.headers(), proof, instant + Duration::from_secs(129)));
    Ok(())
}

#[tokio::test]
async fn unlock_is_rate_limited_and_query_errors_require_a_session() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let local = router(app, 18912, &token());
    let proof = crate::uid("");
    let bad = request(
        "/ui/snapshot?page=bad",
        "",
        HOST,
        ORIGIN,
        &proof,
        String::new(),
    )?;
    assert_eq!(
        local.clone().oneshot(bad).await?.status(),
        StatusCode::UNAUTHORIZED
    );
    for _ in 0..MAX_FAILURES {
        let bad = request(
            "/ui/unlock",
            "",
            HOST,
            ORIGIN,
            &proof,
            "incorrect".to_owned(),
        )?;
        assert_eq!(
            local.clone().oneshot(bad).await?.status(),
            StatusCode::UNAUTHORIZED
        );
    }
    let response = local
        .oneshot(request(
            "/ui/unlock",
            "",
            HOST,
            ORIGIN,
            &proof,
            String::new(),
        )?)
        .await?;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(
        (1..=60).contains(
            &response.headers()[header::RETRY_AFTER]
                .to_str()?
                .parse::<u64>()?
        )
    );
    let mut access = Access::default();
    let instant = Instant::now();
    access
        .failures
        .extend(std::iter::repeat_n(instant, MAX_FAILURES));
    assert_eq!(
        access.retry_after(instant + Duration::from_secs(59)),
        Some(1)
    );
    assert_eq!(access.retry_after(instant + FAILURE_WINDOW), None);
    Ok(())
}
