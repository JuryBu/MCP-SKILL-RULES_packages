use super::{authenticate, issue_otp, router};
use crate::{App, now, sha, test_app, text, token};
use anyhow::{Context, Result};
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode, header},
    response::Response,
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::net::{Ipv4Addr, SocketAddr};
use tower::ServiceExt;
use url::{Url, form_urlencoded::Serializer};

mod r2;
mod refresh_rotation;

const FIRST_ACCOUNT: &str = "fixture-dot";
const SECOND_ACCOUNT: &str = "fixture-gemini";
const CALLBACK: &str = "https://client.example.com/callback?existing=1";
const ALT_CALLBACK: &str = "https://other.example.com/finish";
const FORM_TYPE: &str = "application/x-www-form-urlencoded; charset=UTF-8";

fn account_fixture(app: &App, principal: &str, provider: &str) -> Result<()> {
    app.write(|tx| {
        tx.put(
            &format!("acct:{principal}"),
            &json!({
                "principal_id": principal,
                "provider": provider,
                "queue": "fixture",
                "enabled": true,
                "scopes": ["read", "work", "subscribe"],
                "soft_cap": 1,
                "hard_cap": 1,
                "cooldown_until": 0
            }),
        )
    })
}

fn enabled(app: &App, principal: &str, enabled: bool) -> Result<()> {
    app.write(|tx| {
        let key = format!("acct:{principal}");
        let mut account = tx.require(&key)?;
        account["enabled"] = json!(enabled);
        tx.put(&key, &account)
    })
}

fn otp(app: &App, principal: &str) -> Result<String> {
    let issued = app.write(|tx| issue_otp(tx, principal, None))?;
    assert!(
        issued["expires_at"]
            .as_u64()
            .is_some_and(|expiry| expiry > now())
    );
    Ok(text(&issued, "otp")?.to_owned())
}

#[test]
fn issue_otp_stores_the_lifetime_of_each_new_code() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;

    let mut records = Vec::new();
    for (ttl_seconds, lifetime_ms) in [
        (None, 1_800_000),
        (Some(60), 60_000),
        (Some(3_600), 3_600_000),
    ] {
        let before = now();
        let issued = app.write(|tx| issue_otp(tx, FIRST_ACCOUNT, ttl_seconds))?;
        let expires_at = issued["expires_at"]
            .as_u64()
            .context("missing OTP expiry")?;
        assert!((before + lifetime_ms..=now() + lifetime_ms).contains(&expires_at));
        records.push((
            format!("oauth:otp:{}", sha(text(&issued, "otp")?)),
            expires_at,
        ));
    }

    for (key, expires_at) in records {
        let stored = app.read(|tx| tx.require(&key))?;
        assert_eq!(stored["expires_at"].as_u64(), Some(expires_at));
    }
    for ttl_seconds in [59, 3_601, u64::MAX] {
        let outcome = app.write(|tx| issue_otp(tx, FIRST_ACCOUNT, Some(ttl_seconds)));
        let error = outcome
            .err()
            .context("invalid ttl_seconds unexpectedly accepted")?;
        assert_eq!(error.to_string(), super::INVALID_OTP_TTL);
    }
    Ok(())
}

fn service(app: &App) -> Router {
    router().with_state(app.clone())
}

async fn call(service: &Router, request: Request<Body>) -> Response {
    match service.clone().oneshot(request).await {
        Ok(response) => response,
        Err(impossible) => match impossible {},
    }
}

async fn response_json(response: Response) -> Result<Value> {
    Ok(serde_json::from_slice(
        &to_bytes(response.into_body(), 32_768).await?,
    )?)
}

async fn json_post(service: &Router, path: &str, body: Value) -> Result<Response> {
    let request = Request::post(path)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))?;
    Ok(call(service, request).await)
}

fn encoded(pairs: &[(&str, &str)]) -> String {
    let mut encoder = Serializer::new(String::new());
    for (name, value) in pairs {
        encoder.append_pair(name, value);
    }
    encoder.finish()
}

async fn form_post(service: &Router, path: &str, pairs: &[(&str, &str)]) -> Result<Response> {
    let request = Request::post(path)
        .header(header::CONTENT_TYPE, FORM_TYPE)
        .body(Body::from(encoded(pairs)))?;
    Ok(call(service, request).await)
}

async fn dynamic_client(service: &Router, redirect: &str, name: &str) -> Result<Value> {
    let response = json_post(
        service,
        "/oauth/register",
        json!({
            "redirect_uris": [redirect], "client_name": name, "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
        }),
    )
    .await?;
    assert_eq!(response.status(), StatusCode::CREATED);
    response_json(response).await
}

fn pkce(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier))
}

fn authorization_fields<'data>(
    client: &'data str,
    redirect: &'data str,
    challenge: &'data str,
    principal: &'data str,
) -> [(&'data str, &'data str); 7] {
    [
        ("response_type", "code"),
        ("client_id", client),
        ("redirect_uri", redirect),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256"),
        ("principal_id", principal),
        ("scope", "read"),
    ]
}

fn redirect_fields(response: &Response) -> Result<std::collections::BTreeMap<String, String>> {
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    let location = response
        .headers()
        .get(header::LOCATION)
        .context("缺少授权回调")?
        .to_str()?;
    Ok(Url::parse(location)?.query_pairs().into_owned().collect())
}

async fn authorization_code(
    service: &Router,
    client_id: &str,
    redirect: &str,
    principal: &str,
    otp: &str,
    verifier: &str,
) -> Result<String> {
    let challenge = pkce(verifier);
    let mut fields = authorization_fields(client_id, redirect, &challenge, principal).to_vec();
    fields.push(("otp", otp));
    let response = form_post(service, "/oauth/authorize", &fields).await?;
    Ok(redirect_fields(&response)?
        .remove("code")
        .context("缺少授权码")?)
}

fn code_fields<'data>(
    client: &'data str,
    redirect: &'data str,
    code: &'data str,
    verifier: &'data str,
) -> [(&'data str, &'data str); 5] {
    [
        ("grant_type", "authorization_code"),
        ("client_id", client),
        ("redirect_uri", redirect),
        ("code", code),
        ("code_verifier", verifier),
    ]
}

async fn refresh(service: &Router, client_id: &str, refresh: &str) -> Result<Response> {
    form_post(
        service,
        "/oauth/token",
        &[
            ("grant_type", "refresh_token"),
            ("client_id", client_id),
            ("refresh_token", refresh),
        ],
    )
    .await
}

#[tokio::test]
async fn requested_scopes_stop_at_approval_account_and_grant_limits() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, SECOND_ACCOUNT, "gemini_web")?;
    let gateway = service(&app);
    let registered = dynamic_client(&gateway, CALLBACK, "网页客户端").await?;
    let client_id = text(&registered, "client_id")?;
    let set = async |scopes: Value| {
        crate::local::call(
            &app,
            "pool_manage",
            &json!({
                "action":"set_account_scopes","principal_id":SECOND_ACCOUNT,"scopes":scopes
            }),
        )
        .await
    };
    set(json!(["read", "work"])).await?;
    let approval = otp(&app, SECOND_ACCOUNT)?;
    set(json!(["read", "work", "subscribe"])).await?;
    let verifier = token();
    let challenge = pkce(&verifier);
    let mut request =
        authorization_fields(client_id, CALLBACK, &challenge, SECOND_ACCOUNT).to_vec();
    request.pop();
    request.push(("otp", &approval));
    for denied in ["subscribe", "read unknown", "read read"] {
        request.push(("scope", denied));
        let response = form_post(&gateway, "/oauth/authorize", &request).await?;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(response_json(response).await?["error"], "invalid_scope");
        request.pop();
    }
    request.push(("scope", "read work subscribe"));
    let response = form_post(&gateway, "/oauth/authorize", &request).await?;
    let code = redirect_fields(&response)?
        .remove("code")
        .context("缺少授权码")?;
    let mut exchange = code_fields(client_id, CALLBACK, &code, &verifier).to_vec();
    exchange.push(("scope", "read work subscribe"));
    let issued = response_json(form_post(&gateway, "/oauth/token", &exchange).await?).await?;
    assert_eq!(issued["scope"], "read work");
    let access = text(&issued, "access_token")?;
    assert_eq!(
        authenticate(&app, access)?["scopes"],
        json!(["read", "work"])
    );
    let current = text(&issued, "refresh_token")?;
    let excess = form_post(
        &gateway,
        "/oauth/token",
        &[
            ("client_id", client_id),
            ("grant_type", "refresh_token"),
            ("refresh_token", current),
            ("scope", "read subscribe"),
        ],
    )
    .await?;
    assert_eq!(response_json(excess).await?["error"], "invalid_scope");
    set(json!(["read"])).await?;
    assert_eq!(authenticate(&app, access)?["scopes"], json!(["read"]));
    let refresh_request = [
        ("client_id", client_id),
        ("grant_type", "refresh_token"),
        ("refresh_token", current),
        ("scope", "read work"),
    ];
    let rotated =
        response_json(form_post(&gateway, "/oauth/token", &refresh_request).await?).await?;
    assert_eq!(rotated["scope"], "read");
    set(json!(["read", "work", "subscribe"])).await?;
    assert_eq!(
        authenticate(&app, text(&rotated, "access_token")?)?["scopes"],
        json!(["read"])
    );
    Ok(())
}

#[tokio::test]
async fn refresh_keeps_the_narrower_scope_of_the_first_exchange() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, SECOND_ACCOUNT, "gemini_web")?;
    let gateway = service(&app);
    let registered = dynamic_client(&gateway, CALLBACK, "网页客户端").await?;
    let client_id = text(&registered, "client_id")?;
    let verifier = token();
    let challenge = pkce(&verifier);
    let mut request =
        authorization_fields(client_id, CALLBACK, &challenge, SECOND_ACCOUNT).to_vec();
    request.pop();
    request.push(("scope", "read work"));
    let approval = otp(&app, SECOND_ACCOUNT)?;
    request.push(("otp", &approval));
    let code = redirect_fields(&form_post(&gateway, "/oauth/authorize", &request).await?)?
        .remove("code")
        .context("缺少授权码")?;
    let mut exchange = code_fields(client_id, CALLBACK, &code, &verifier).to_vec();
    exchange.push(("scope", "read"));
    let issued = response_json(form_post(&gateway, "/oauth/token", &exchange).await?).await?;
    assert_eq!(issued["scope"], "read");
    let renewed =
        response_json(refresh(&gateway, client_id, text(&issued, "refresh_token")?).await?).await?;
    assert_eq!(renewed["scope"], "read");
    Ok(())
}

#[tokio::test]
async fn client_registration_is_still_a_strict_scope_ceiling() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, SECOND_ACCOUNT, "gemini_web")?;
    let gateway = service(&app);
    let registered = response_json(json_post(&gateway,"/oauth/register",json!({
        "redirect_uris":[CALLBACK],"client_name":"只读示例","token_endpoint_auth_method":"none","scope":"read"
    })).await?).await?;
    let client_id = text(&registered, "client_id")?;
    let challenge = pkce(&token());
    let mut request =
        authorization_fields(client_id, CALLBACK, &challenge, SECOND_ACCOUNT).to_vec();
    request.pop();
    request.push(("scope", "read work"));
    let approval = otp(&app, SECOND_ACCOUNT)?;
    request.push(("otp", &approval));
    let response = form_post(&gateway, "/oauth/authorize", &request).await?;
    assert_eq!(response_json(response).await?["error"], "invalid_scope");
    Ok(())
}

#[tokio::test]
async fn metadata_uses_ingress_and_non_oauth_paths_are_absent() -> Result<()> {
    let (_directory, app) = test_app()?;
    let service = service(&app);
    app.write(|tx| tx.put("config:ingress", &json!(["https://gateway.example.com/"])))?;
    for path in [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/mcp.json",
    ] {
        let response = call(
            &service,
            Request::get(path)
                .header(header::HOST, "untrusted.example.com")
                .header(header::ORIGIN, "https://client.example.com")
                .body(Body::empty())?,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let metadata = response_json(response).await?;
        assert_eq!(metadata["resource"], "https://gateway.example.com/mcp");
        assert_eq!(
            metadata["authorization_servers"],
            json!(["https://gateway.example.com"])
        );
        assert_eq!(metadata["bearer_methods_supported"], json!(["header"]));
    }
    let response = call(
        &service,
        Request::get("/.well-known/oauth-authorization-server").body(Body::empty())?,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let metadata = response_json(response).await?;
    for (field, suffix) in [
        ("authorization_endpoint", "authorize"),
        ("token_endpoint", "token"),
        ("registration_endpoint", "register"),
        ("revocation_endpoint", "revoke"),
    ] {
        assert_eq!(
            metadata[field],
            format!("https://gateway.example.com/oauth/{suffix}")
        );
    }
    assert_eq!(
        metadata["code_challenge_methods_supported"],
        json!(["S256"])
    );
    assert_eq!(
        call(&service, Request::get("/v1/accounts").body(Body::empty())?)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    Ok(())
}

#[tokio::test]
async fn registration_rejects_unapproved_uri_forms() -> Result<()> {
    let (_directory, app) = test_app()?;
    let service = service(&app);
    for redirect in [
        "http://client.example.com/return",
        "http://127.1/return",
        "http://localhost.example.com/return",
        "https://client.example.com/return#fragment",
        "https://@client.example.com/return",
        "https://client.example.com/return?%63ode=placeholder",
        "https://client.example.com/return%zz",
    ] {
        let response = json_post(
            &service,
            "/oauth/register",
            json!({"redirect_uris":[redirect]}),
        )
        .await?;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            response_json(response).await?["error"],
            "invalid_redirect_uri"
        );
    }
    for redirect in [
        "http://localhost:9876/return",
        "http://127.0.0.1:9876/return",
        CALLBACK,
    ] {
        let client = dynamic_client(&service, redirect, "注册测试").await?;
        assert_eq!(client["redirect_uris"], json!([redirect]));
        assert!(client.get("client_secret").is_none());
    }
    assert_eq!(app.read(|tx| tx.scan("oauth:client:"))?.len(), 3);
    Ok(())
}

#[tokio::test]
async fn expired_approval_page_can_be_reopened_without_extending_the_code() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    let client = dynamic_client(&service(&app), CALLBACK, "Approval").await?;
    let challenge = pkce(&"v".repeat(43));
    let fields: super::Fields = authorization_fields(
        text(&client, "client_id")?,
        CALLBACK,
        &challenge,
        FIRST_ACCOUNT,
    )
    .into_iter()
    .map(|(key, value)| (key.to_owned(), value.to_owned()))
    .collect();
    let issued = app.write(|tx| issue_otp(tx, FIRST_ACCOUNT, None))?;
    let expires = issued["expires_at"].as_u64().context("missing expiry")?;
    let open_page = |at| {
        app.read(|tx| {
            let page = super::grants::prepare(&app, tx, &fields, None, at)?
                .map_err(|failure| anyhow::anyhow!("approval page: {failure:?}"))?;
            Ok(page.approval_id)
        })
    };
    let submit = |reference, at| {
        app.write(|tx| {
            let post = super::Fields::from([
                ("approval_id".to_owned(), reference),
                ("otp".to_owned(), text(&issued, "otp")?.to_owned()),
            ]);
            super::grants::approve(&app, tx, &post, None, at)
        })
    };
    let original = open_page(expires - 1_800_000)?;
    let later = expires - 1_200_000;
    assert!(matches!(
        submit(original, later)?,
        Err(super::Failure::ApprovalPageExpired)
    ));
    let expired_page = open_page(expires - 2_400_000)?;
    let raw_code = text(&issued, "otp")?;
    let response = form_post(
        &service(&app),
        "/oauth/authorize",
        &[("approval_id", &expired_page), ("otp", raw_code)],
    )
    .await?;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(!response.headers().contains_key(header::LOCATION));
    let rejected = response_json(response).await?;
    assert_eq!(rejected["error"], "access_denied");
    assert!(text(&rejected, "message")?.contains("重新发起连接"));
    let record = app.read(|tx| tx.require(&format!("oauth:otp:{}", sha(raw_code))))?;
    assert_eq!(record["expires_at"], expires);
    let fresh = open_page(later)?;
    assert!(submit(fresh.clone(), later)?.is_ok());
    assert!(matches!(
        submit(fresh, later)?,
        Err(super::Failure::AccessDenied)
    ));
    Ok(())
}

#[tokio::test]
async fn approval_page_binds_otp_to_account_and_preserves_state() -> Result<()> {
    let (directory, app) = test_app()?;
    let config = app.config.as_ref().clone();
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    account_fixture(&app, SECOND_ACCOUNT, "gemini_web")?;
    let gateway = service(&app);
    let client = dynamic_client(&gateway, CALLBACK, "<script>示例</script>").await?;
    let client_id = text(&client, "client_id")?;
    let verifier = "v".repeat(43);
    let challenge = pkce(&verifier);
    let otp = otp(&app, FIRST_ACCOUNT)?;
    let mut wrong_account =
        authorization_fields(client_id, CALLBACK, &challenge, SECOND_ACCOUNT).to_vec();
    wrong_account.push(("otp", &otp));
    let response = form_post(&gateway, "/oauth/authorize", &wrong_account).await?;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(response.headers().get(header::LOCATION).is_none());
    let wrong_error = response_json(response).await?.to_string();
    assert!(
        !wrong_error.contains(FIRST_ACCOUNT)
            && !wrong_error.contains(SECOND_ACCOUNT)
            && !wrong_error.contains(&otp)
    );

    let state = "原始 state + & /";
    let mut request_fields =
        authorization_fields(client_id, CALLBACK, &challenge, FIRST_ACCOUNT).to_vec();
    request_fields.push(("state", state));
    let location = format!("/oauth/authorize?{}", encoded(&request_fields));
    let page = call(&gateway, Request::get(location).body(Body::empty())?).await;
    assert_eq!(page.status(), StatusCode::OK);
    assert_eq!(
        page.headers()
            .get("referrer-policy")
            .and_then(|value| value.to_str().ok()),
        Some("strict-origin")
    );
    assert!(page.headers().get("content-security-policy").is_some());
    let html = String::from_utf8(to_bytes(page.into_body(), 32_768).await?.to_vec())?;
    assert!(html.contains("&lt;script&gt;示例&lt;/script&gt;"));
    assert!(html.contains("审批页有效 10 分钟") && html.contains("审批码默认有效 30 分钟"));
    assert!(!html.contains("<script>") && !html.contains(&otp) && !html.contains(FIRST_ACCOUNT));
    let approval = html
        .split_once("name=\"approval_id\" value=\"")
        .context("缺少审批表单")?
        .1
        .split_once('"')
        .context("缺少审批引用")?
        .0;
    drop(gateway);
    drop(app);
    let app = App::open(directory.path(), config)?;
    let gateway = service(&app);
    let tampered = format!("{approval}A");
    let denied = form_post(
        &gateway,
        "/oauth/authorize",
        &[("approval_id", &tampered), ("otp", &otp)],
    )
    .await?;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    let response = form_post(
        &gateway,
        "/oauth/authorize",
        &[
            ("approval_id", approval),
            ("otp", &otp),
            ("principal_id", SECOND_ACCOUNT),
        ],
    )
    .await?;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let response = form_post(
        &gateway,
        "/oauth/authorize",
        &[("approval_id", approval), ("otp", &otp)],
    )
    .await?;
    let parameters = redirect_fields(&response)?;
    assert_eq!(parameters.get("state").map(String::as_str), Some(state));
    assert_eq!(parameters.get("existing").map(String::as_str), Some("1"));
    let code = parameters.get("code").context("缺少授权码")?;
    let response = form_post(
        &gateway,
        "/oauth/authorize",
        &[("approval_id", approval), ("otp", &otp)],
    )
    .await?;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = form_post(
        &gateway,
        "/oauth/token",
        &code_fields(client_id, CALLBACK, code, &verifier),
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let issued = response_json(response).await?;
    let landed = authenticate(&app, text(&issued, "access_token")?)?;
    assert_eq!(landed["principal_id"], FIRST_ACCOUNT);
    assert_eq!(landed["scopes"], json!(["read"]));
    Ok(())
}

#[tokio::test]
async fn code_and_pkce_are_single_use_and_exact() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    let service = service(&app);
    let client = dynamic_client(&service, CALLBACK, "测试客户端").await?;
    let stranger = dynamic_client(&service, CALLBACK, "另一客户端").await?;
    let client_id = text(&client, "client_id")?;
    let stranger_id = text(&stranger, "client_id")?;
    let verifier = "m".repeat(43);
    let wrong_verifier = "n".repeat(43);
    let challenge = pkce(&verifier);
    let otp = otp(&app, FIRST_ACCOUNT)?;
    let mut plain = authorization_fields(client_id, CALLBACK, &challenge, FIRST_ACCOUNT);
    plain[4] = ("code_challenge_method", "plain");
    let mut plain = plain.to_vec();
    plain.push(("otp", &otp));
    assert_eq!(
        form_post(&service, "/oauth/authorize", &plain)
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    let code = authorization_code(
        &service,
        client_id,
        CALLBACK,
        FIRST_ACCOUNT,
        &otp,
        &verifier,
    )
    .await?;

    let wrong_media = json_post(
        &service,
        "/oauth/token",
        json!({"grant_type":"authorization_code"}),
    )
    .await?;
    assert_eq!(wrong_media.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    let wrong_redirect = "https://client.example.com/callback?existing=1&extra=1";
    for attempt in [
        code_fields(stranger_id, CALLBACK, &code, &verifier),
        code_fields(client_id, wrong_redirect, &code, &verifier),
        code_fields(client_id, CALLBACK, &code, &wrong_verifier),
    ] {
        let response = form_post(&service, "/oauth/token", &attempt).await?;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(response_json(response).await?["error"], "invalid_grant");
    }
    for extra in ["&client%5fid=wrong", "&unused=%ff", "&unused=%z0"] {
        let body = format!(
            "{}{extra}",
            encoded(&code_fields(client_id, CALLBACK, &code, &verifier))
        );
        let response = call(
            &service,
            Request::post("/oauth/token")
                .header(header::CONTENT_TYPE, FORM_TYPE)
                .body(Body::from(body))?,
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(response_json(response).await?["error"], "invalid_request");
    }
    let response = form_post(
        &service,
        "/oauth/token",
        &code_fields(client_id, CALLBACK, &code, &verifier),
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let issued = response_json(response).await?;
    let access = text(&issued, "access_token")?;
    let refreshed = refresh(&service, client_id, text(&issued, "refresh_token")?).await?;
    assert_eq!(refreshed.status(), StatusCode::OK);
    let rotated = response_json(refreshed).await?;
    let rotated_access = text(&rotated, "access_token")?;
    let rotated_refresh = text(&rotated, "refresh_token")?;
    for attempt in [
        code_fields(stranger_id, CALLBACK, &code, &verifier),
        code_fields(client_id, wrong_redirect, &code, &verifier),
        code_fields(client_id, CALLBACK, &code, &wrong_verifier),
    ] {
        let denied = form_post(&service, "/oauth/token", &attempt).await?;
        assert_eq!(denied.status(), StatusCode::BAD_REQUEST);
        assert!(authenticate(&app, access).is_ok());
        assert!(authenticate(&app, rotated_access).is_ok());
    }
    let replay = form_post(
        &service,
        "/oauth/token",
        &code_fields(client_id, CALLBACK, &code, &verifier),
    )
    .await?;
    assert_eq!(replay.status(), StatusCode::BAD_REQUEST);
    let failure = response_json(replay).await?;
    assert_eq!(failure["error"], "invalid_grant");
    assert!(text(&failure, "error_description")?.is_ascii());
    assert!(!failure.to_string().contains(&code));
    assert!(authenticate(&app, access).is_err());
    assert!(authenticate(&app, rotated_access).is_err());
    assert_eq!(
        refresh(&service, client_id, rotated_refresh)
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    Ok(())
}

#[tokio::test]
async fn grant_rotation_and_replay_survive_reopen_without_cross_account_revocation() -> Result<()> {
    let (directory, app) = test_app()?;
    let config = app.config.as_ref().clone();
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    account_fixture(&app, SECOND_ACCOUNT, "gemini_web")?;
    let router = service(&app);
    let first_client = dynamic_client(&router, CALLBACK, "第一个客户端").await?;
    let first_id = text(&first_client, "client_id")?;
    let second_client = dynamic_client(&router, ALT_CALLBACK, "第二个客户端").await?;
    let second_id = text(&second_client, "client_id")?;
    let verifier = "g".repeat(43);
    let first_otp = otp(&app, FIRST_ACCOUNT)?;
    let second_otp = otp(&app, SECOND_ACCOUNT)?;
    let first_code = authorization_code(
        &router,
        first_id,
        CALLBACK,
        FIRST_ACCOUNT,
        &first_otp,
        &verifier,
    )
    .await?;
    drop(router);
    drop(app);

    let app = App::open(directory.path(), config.clone())?;
    let router = service(&app);
    let second_code = authorization_code(
        &router,
        second_id,
        ALT_CALLBACK,
        SECOND_ACCOUNT,
        &second_otp,
        &verifier,
    )
    .await?;
    let first_response = form_post(
        &router,
        "/oauth/token",
        &code_fields(first_id, CALLBACK, &first_code, &verifier),
    )
    .await?;
    let second_response = form_post(
        &router,
        "/oauth/token",
        &code_fields(second_id, ALT_CALLBACK, &second_code, &verifier),
    )
    .await?;
    assert_eq!(first_response.status(), StatusCode::OK);
    assert_eq!(second_response.status(), StatusCode::OK);
    let initial = response_json(first_response).await?;
    let unrelated = response_json(second_response).await?;
    let initial_access = text(&initial, "access_token")?;
    let initial_refresh = text(&initial, "refresh_token")?;
    let other_access = text(&unrelated, "access_token")?;
    assert_eq!(
        authenticate(&app, initial_access)?["principal_id"],
        FIRST_ACCOUNT
    );
    drop(router);
    drop(app);

    let app = App::open(directory.path(), config.clone())?;
    let router = service(&app);
    let response = refresh(&router, first_id, initial_refresh).await?;
    assert_eq!(response.status(), StatusCode::OK);
    let rotated = response_json(response).await?;
    let replacement = text(&rotated, "refresh_token")?;
    let replacement_access = text(&rotated, "access_token")?;
    assert!(replacement != initial_refresh && replacement_access != initial_access);
    assert_eq!(
        authenticate(&app, replacement_access)?["principal_id"],
        FIRST_ACCOUNT
    );
    let foreign_replay = refresh(&router, second_id, initial_refresh).await?;
    assert_eq!(foreign_replay.status(), StatusCode::BAD_REQUEST);
    assert!(authenticate(&app, replacement_access).is_ok());
    app.write(|tx| {
        let key = format!("oauth:refresh:{}", sha(initial_refresh));
        let mut record = tx.require(&key)?;
        record["consumed_at"] = json!(now().saturating_sub(super::grants::REFRESH_RACE_WINDOW_MS));
        tx.put(&key, &record)
    })?;
    let replay = refresh(&router, first_id, initial_refresh).await?;
    assert_eq!(replay.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        replay
            .extensions()
            .get::<super::TokenFailure>()
            .map(|audit| audit.reason),
        Some("refresh_replay")
    );
    assert_eq!(response_json(replay).await?["error"], "invalid_grant");
    assert!(authenticate(&app, initial_access).is_err());
    assert!(authenticate(&app, replacement_access).is_err());
    assert_eq!(
        authenticate(&app, other_access)?["principal_id"],
        SECOND_ACCOUNT
    );
    drop(router);
    drop(app);

    let app = App::open(directory.path(), config)?;
    let router = service(&app);
    assert!(authenticate(&app, replacement_access).is_err());
    assert_eq!(
        refresh(&router, first_id, replacement).await?.status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        authenticate(&app, other_access)?["principal_id"],
        SECOND_ACCOUNT
    );
    let secrets = [
        initial_access,
        initial_refresh,
        replacement,
        replacement_access,
        &first_code,
        &first_otp,
    ];
    let records = app.read(|tx| tx.scan("oauth:"))?;
    assert!(records.iter().all(|(key, record)| {
        let data = record.to_string();
        secrets
            .iter()
            .all(|secret| !key.contains(*secret) && !data.contains(*secret))
    }));
    Ok(())
}

#[tokio::test]
async fn explicit_revoke_requires_client_ownership_and_separates_access_from_refresh() -> Result<()>
{
    let (_directory, app) = test_app()?;
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    let service = service(&app);
    let client = dynamic_client(&service, CALLBACK, "测试客户端").await?;
    let client_id = text(&client, "client_id")?;
    let foreign = dynamic_client(&service, CALLBACK, "另一客户端").await?;
    let foreign_id = text(&foreign, "client_id")?;
    let verifier = "r".repeat(43);
    let otp = otp(&app, FIRST_ACCOUNT)?;
    let code = authorization_code(
        &service,
        client_id,
        CALLBACK,
        FIRST_ACCOUNT,
        &otp,
        &verifier,
    )
    .await?;
    let response = form_post(
        &service,
        "/oauth/token",
        &code_fields(client_id, CALLBACK, &code, &verifier),
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let issued = response_json(response).await?;
    let access = text(&issued, "access_token")?;
    let refresh_token = text(&issued, "refresh_token")?;
    let response = form_post(
        &service,
        "/oauth/revoke",
        &[("client_id", foreign_id), ("token", refresh_token)],
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(authenticate(&app, access).is_ok());
    let response = form_post(
        &service,
        "/oauth/revoke",
        &[("client_id", client_id), ("token", access)],
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(authenticate(&app, access).is_err());
    let response = refresh(&service, client_id, refresh_token).await?;
    assert_eq!(response.status(), StatusCode::OK);
    let rotated = response_json(response).await?;
    let replacement = text(&rotated, "refresh_token")?;
    let replacement_access = text(&rotated, "access_token")?;
    let response = form_post(
        &service,
        "/oauth/revoke",
        &[("client_id", client_id), ("token", replacement)],
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(authenticate(&app, replacement_access).is_err());
    assert_eq!(
        refresh(&service, client_id, replacement).await?.status(),
        StatusCode::BAD_REQUEST
    );
    Ok(())
}

#[tokio::test]
async fn confidential_client_authentication_never_stores_the_raw_secret() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    let service = service(&app);
    let response = json_post(
        &service,
        "/oauth/register",
        json!({
            "redirect_uris":[CALLBACK], "token_endpoint_auth_method":"client_secret_basic",
            "grant_types":["authorization_code"]
        }),
    )
    .await?;
    assert_eq!(response.status(), StatusCode::CREATED);
    let registration = response_json(response).await?;
    let client_id = text(&registration, "client_id")?;
    let secret = text(&registration, "client_secret")?;
    let stored = app.read(|tx| tx.require(&format!("oauth:client:{client_id}")))?;
    assert!(!stored.to_string().contains(secret));
    assert_eq!(stored["secret_hash"], sha(secret));
    let verifier = "p".repeat(43);
    let otp = otp(&app, FIRST_ACCOUNT)?;
    let code = authorization_code(
        &service,
        client_id,
        CALLBACK,
        FIRST_ACCOUNT,
        &otp,
        &verifier,
    )
    .await?;
    let fields = code_fields(client_id, CALLBACK, &code, &verifier);
    assert_eq!(
        form_post(&service, "/oauth/token", &fields).await?.status(),
        StatusCode::UNAUTHORIZED
    );
    let authorization = format!("Basic {}", STANDARD.encode(format!("{client_id}:{secret}")));
    let request = Request::post("/oauth/token")
        .header(header::CONTENT_TYPE, FORM_TYPE)
        .header(header::AUTHORIZATION, authorization)
        .body(Body::from(encoded(&fields)))?;
    let response = call(&service, request).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response_json(response)
            .await?
            .get("refresh_token")
            .is_none()
    );
    Ok(())
}

#[tokio::test]
async fn expired_otp_and_disabled_accounts_fail_closed() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    let service = service(&app);
    let client = dynamic_client(&service, CALLBACK, "测试客户端").await?;
    let client_id = text(&client, "client_id")?;
    let verifier = "f".repeat(43);
    let challenge = pkce(&verifier);
    let expired = otp(&app, FIRST_ACCOUNT)?;
    app.write(|tx| {
        let key = format!("oauth:otp:{}", sha(&expired));
        let mut record = tx.require(&key)?;
        record["expires_at"] = json!(0);
        tx.put(&key, &record)
    })?;
    let mut fields = authorization_fields(client_id, CALLBACK, &challenge, FIRST_ACCOUNT).to_vec();
    fields.push(("otp", &expired));
    let denied = form_post(&service, "/oauth/authorize", &fields).await?;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    let denied = response_json(denied).await?;
    assert_eq!(denied["error"], "access_denied");
    assert!(text(&denied, "message")?.contains("一次性审批码已过期"));
    assert!(text(&denied, "message")?.contains("请在本机重新签发"));
    assert!(
        app.read(|tx| tx.get(&format!("oauth:otp:{}", sha(&expired))))?
            .is_none()
    );
    let valid = otp(&app, FIRST_ACCOUNT)?;
    let authorization = authorization_code(
        &service,
        client_id,
        CALLBACK,
        FIRST_ACCOUNT,
        &valid,
        &verifier,
    )
    .await?;
    let response = form_post(
        &service,
        "/oauth/token",
        &code_fields(client_id, CALLBACK, &authorization, &verifier),
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let issued = response_json(response).await?;
    let raw = text(&issued, "access_token")?;
    assert!(authenticate(&app, raw).is_ok());
    enabled(&app, FIRST_ACCOUNT, false)?;
    assert!(app.write(|tx| issue_otp(tx, FIRST_ACCOUNT, None)).is_err());
    assert!(authenticate(&app, raw).is_err());
    assert_eq!(
        refresh(&service, client_id, text(&issued, "refresh_token")?)
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    Ok(())
}

#[tokio::test]
async fn resource_scope_and_access_expiry_are_enforced() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    let service = service(&app);
    let client = dynamic_client(&service, CALLBACK, "资源范围测试").await?;
    let client_id = text(&client, "client_id")?;
    let verifier = "s".repeat(43);
    let challenge = pkce(&verifier);
    let otp = otp(&app, FIRST_ACCOUNT)?;
    let outside = "https://other.example.com/mcp";
    let mut approval =
        authorization_fields(client_id, CALLBACK, &challenge, FIRST_ACCOUNT).to_vec();
    approval.extend([("otp", otp.as_str()), ("resource", outside)]);
    let response = form_post(&service, "/oauth/authorize", &approval).await?;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(response_json(response).await?["error"], "invalid_target");
    let code = authorization_code(
        &service,
        client_id,
        CALLBACK,
        FIRST_ACCOUNT,
        &otp,
        &verifier,
    )
    .await?;
    let mut exchange = code_fields(client_id, CALLBACK, &code, &verifier).to_vec();
    exchange.push(("resource", outside));
    let response = form_post(&service, "/oauth/token", &exchange).await?;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(response_json(response).await?["error"], "invalid_target");
    let _ = exchange.pop();
    let response = form_post(&service, "/oauth/token", &exchange).await?;
    assert_eq!(response.status(), StatusCode::OK);
    let issued = response_json(response).await?;
    let raw = text(&issued, "access_token")?;
    assert_eq!(authenticate(&app, raw)?["scopes"], json!(["read"]));
    let refresh_token = text(&issued, "refresh_token")?;
    let elevation = form_post(
        &service,
        "/oauth/token",
        &[
            ("grant_type", "refresh_token"),
            ("client_id", client_id),
            ("refresh_token", refresh_token),
            ("scope", "work"),
        ],
    )
    .await?;
    assert_eq!(elevation.status(), StatusCode::BAD_REQUEST);
    assert_eq!(response_json(elevation).await?["error"], "invalid_scope");
    app.write(|tx| {
        let key = format!("oauth:access:{}", sha(raw));
        let mut access = tx.require(&key)?;
        access["expires_at"] = json!(0);
        tx.put(&key, &access)
    })?;
    assert!(authenticate(&app, raw).is_err());
    assert_eq!(
        refresh(&service, client_id, refresh_token).await?.status(),
        StatusCode::OK
    );
    Ok(())
}

#[test]
fn static_credentials_are_hashed_scoped_and_disabled() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    let raw = token();
    let key = format!("static:{}", sha(&raw));
    app.write(|tx| {
        tx.put(
            &key,
            &json!({"principal_id": FIRST_ACCOUNT, "scopes":["read","subscribe"]}),
        )
    })?;
    assert_eq!(
        authenticate(&app, &raw)?["scopes"],
        json!(["read", "subscribe"])
    );
    app.write(|tx| {
        let account_key = format!("acct:{FIRST_ACCOUNT}");
        let mut account = tx.require(&account_key)?;
        account["scopes"] = json!(["read", "work"]);
        tx.put(&account_key, &account)
    })?;
    assert_eq!(authenticate(&app, &raw)?["scopes"], json!(["read"]));
    enabled(&app, FIRST_ACCOUNT, false)?;
    assert!(authenticate(&app, &raw).is_err());
    enabled(&app, FIRST_ACCOUNT, true)?;
    app.write(|tx| {
        tx.put(
            &key,
            &json!({"principal_id": FIRST_ACCOUNT, "enabled":false}),
        )
    })?;
    assert!(authenticate(&app, &raw).is_err());
    assert!(authenticate(&app, "not-a-fixture-credential").is_err());
    Ok(())
}

#[tokio::test]
async fn registration_throttles_the_peer_not_a_forwarded_header() -> Result<()> {
    let (directory, app) = test_app()?;
    let config = app.config.as_ref().clone();
    let get_request = |peer_octet, claimed_client| -> Result<Request<Body>> {
        let mut request = Request::new(Body::from(json!({"redirect_uris":[CALLBACK]}).to_string()));
        *request.method_mut() = Method::POST;
        *request.uri_mut() = "/oauth/register".parse()?;
        request
            .headers_mut()
            .insert(header::CONTENT_TYPE, "application/json".parse()?);
        request.headers_mut().insert(
            "x-forwarded-for",
            format!("192.0.2.{claimed_client}").parse()?,
        );
        request
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from((
                Ipv4Addr::new(192, 0, 2, peer_octet),
                43121,
            ))));
        Ok(request)
    };
    let router = service(&app);
    for claimed_client in 1..=12 {
        assert_eq!(
            call(&router, get_request(20, claimed_client)?)
                .await
                .status(),
            StatusCode::CREATED
        );
    }
    drop(router);
    let router = service(&app);
    let denied = call(&router, get_request(20, 13)?).await;
    assert_eq!(denied.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        denied
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok()),
        Some("60")
    );
    assert_eq!(
        call(&router, get_request(21, 14)?).await.status(),
        StatusCode::CREATED
    );
    drop(router);
    drop(app);

    let reopened = App::open(directory.path(), config.clone())?;
    assert_eq!(
        call(&service(&reopened), get_request(20, 13)?)
            .await
            .status(),
        StatusCode::CREATED
    );
    drop(reopened);

    let mut config = config;
    config["oauth_trusted_proxy_ips"] = json!(["192.0.2.20"]);
    config["oauth_forwarded_ip_header"] = json!("x-forwarded-for");
    let app = App::open(directory.path(), config)?;
    let router = service(&app);
    assert_eq!(
        call(&router, get_request(20, 15)?).await.status(),
        StatusCode::CREATED
    );
    for _ in 0..12 {
        let mut direct_peer = get_request(20, 15)?;
        direct_peer.headers_mut().remove("x-forwarded-for");
        assert_eq!(
            call(&router, direct_peer).await.status(),
            StatusCode::CREATED
        );
    }
    let mut duplicate = get_request(20, 16)?;
    duplicate
        .headers_mut()
        .append("x-forwarded-for", "192.0.2.17".parse()?);
    assert_eq!(
        call(&router, duplicate).await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    Ok(())
}

#[tokio::test]
async fn authorization_get_and_post_share_an_app_budget_without_writing_counters() -> Result<()> {
    let (_directory, app) = test_app()?;
    let (_separate_directory, separate) = test_app()?;
    let router = service(&app);
    let client = dynamic_client(&router, CALLBACK, "Approval").await?;
    let challenge = pkce(&"v".repeat(43));
    let fields = authorization_fields(
        text(&client, "client_id")?,
        CALLBACK,
        &challenge,
        FIRST_ACCOUNT,
    );
    let location = format!("/oauth/authorize?{}", encoded(&fields));
    app.write(|tx| {
        tx.put("oauth:rate_window", &json!(now() / 60_000 + 1))?;
        tx.put("oauth:rate:authorize:global", &json!(240))
    })?;
    let before = app.read(|tx| tx.scan("oauth:"))?;
    let new_get = || Request::get(location.as_str()).body(Body::empty());
    for _ in 0..29 {
        assert_eq!(call(&router, new_get()?).await.status(), StatusCode::OK);
    }
    let cloned = service(&app.clone());
    assert_eq!(
        form_post(&cloned, "/oauth/authorize", &fields)
            .await?
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(&router, new_get()?).await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    let denied = form_post(&cloned, "/oauth/authorize", &fields).await?;
    assert_eq!(denied.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        denied
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok()),
        Some("60")
    );
    let separate_router = service(&separate);
    assert_eq!(
        call(
            &separate_router,
            Request::get("/oauth/authorize").body(Body::empty())?
        )
        .await
        .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(app.read(|tx| tx.scan("oauth:"))?, before);
    Ok(())
}

#[tokio::test]
async fn approval_get_does_not_wait_for_a_ledger_writer() -> Result<()> {
    use std::time::Duration;

    let (_directory, app) = test_app()?;
    let router = service(&app);
    let client = dynamic_client(&router, CALLBACK, "Approval").await?;
    let challenge = pkce(&"v".repeat(43));
    let fields = authorization_fields(
        text(&client, "client_id")?,
        CALLBACK,
        &challenge,
        FIRST_ACCOUNT,
    );
    let request =
        Request::get(format!("/oauth/authorize?{}", encoded(&fields))).body(Body::empty())?;
    let (holding, started) = tokio::sync::oneshot::channel();
    let (release, waiting_for_release) = std::sync::mpsc::channel();
    let timeout = Duration::from_secs(10);
    let writer = std::thread::spawn(move || {
        app.write(|_| {
            holding.send(()).ok().context("approval read cancelled")?;
            waiting_for_release.recv_timeout(timeout)?;
            Ok(())
        })
    });

    tokio::time::timeout(timeout, started).await??;
    let page = call(&router, request).await;
    let released = release.send(());
    writer
        .join()
        .map_err(|_| anyhow::anyhow!("ledger writer panicked"))??;
    released.context("approval GET waited for the writer to stop")?;
    assert_eq!(page.status(), StatusCode::OK);
    Ok(())
}
