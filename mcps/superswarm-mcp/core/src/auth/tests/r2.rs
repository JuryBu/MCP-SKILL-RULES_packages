use super::{
    CALLBACK, FIRST_ACCOUNT, FORM_TYPE, account_fixture, authorization_code, authorization_fields,
    call, code_fields, dynamic_client, encoded, form_post, otp, pkce, redirect_fields,
    response_json, service,
};
use crate::auth::{Failure, Fields, authenticate, clients, grants};
use crate::{App, now, sha, test_app, text};
use anyhow::{Context, Result};
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{Method, Request, StatusCode, header},
    response::Response,
};
use serde_json::json;
use std::net::{Ipv4Addr, SocketAddr};

const PRIMARY: &str = "https://first.example.com";
const SECONDARY: &str = "https://second.example.com:8443";
const SECONDARY_HOST: &str = "second.example.com:8443";
const CLIENT_ORIGIN: &str = "https://client.example.com";

fn public_gateway(app: &App) -> Result<Router> {
    app.write(|tx| tx.put("config:ingress", &json!([PRIMARY, SECONDARY])))?;
    Ok(crate::gateway::public(app.clone()))
}

fn browser_response(response: &Response, origin: &str, status: StatusCode) {
    assert_eq!(response.status(), status);
    let headers = response.headers();
    assert_eq!(
        headers
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|value| value.to_str().ok()),
        Some(origin)
    );
    assert!(
        headers
            .get(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
            .is_none()
    );
    assert_eq!(
        headers
            .get(header::CACHE_CONTROL)
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
}

async fn browser_form(
    gateway: &Router,
    endpoint: &str,
    origin: &str,
    fields: &[(&str, &str)],
) -> Result<Response> {
    let request = Request::post(endpoint)
        .header(header::HOST, SECONDARY_HOST)
        .header(header::ORIGIN, origin)
        .header(header::CONTENT_TYPE, FORM_TYPE)
        .body(Body::from(encoded(fields)))?;
    Ok(call(gateway, request).await)
}

#[tokio::test]
async fn discovery_uses_only_an_exact_configured_authority() -> Result<()> {
    let (_directory, app) = test_app()?;
    let gateway = public_gateway(&app)?;
    for (host, expected) in [
        ("SECOND.EXAMPLE.COM:8443", SECONDARY),
        ("second.example.com", PRIMARY),
        ("second.example.com:8444", PRIMARY),
        ("second.example.com.attacker.example.com:8443", PRIMARY),
        ("second.example.com:8443@[::1]:8443", PRIMARY),
        ("other.example.com", PRIMARY),
    ] {
        let response = call(
            &gateway,
            Request::get("/.well-known/oauth-authorization-server")
                .header(header::HOST, host)
                .header("x-forwarded-host", SECONDARY_HOST)
                .header(header::ORIGIN, CLIENT_ORIGIN)
                .body(Body::empty())?,
        )
        .await;
        browser_response(&response, CLIENT_ORIGIN, StatusCode::OK);
        let metadata = response_json(response).await?;
        assert_eq!(metadata["issuer"], expected);
        assert_eq!(
            metadata["token_endpoint"],
            format!("{expected}/oauth/token")
        );
    }
    for path in [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/mcp.json",
    ] {
        let response = call(
            &gateway,
            Request::get(path)
                .header(header::HOST, SECONDARY_HOST)
                .body(Body::empty())?,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let metadata = response_json(response).await?;
        assert_eq!(metadata["resource"], format!("{SECONDARY}/mcp"));
        assert_eq!(metadata["authorization_servers"], json!([SECONDARY]));
    }
    let duplicate = Request::get("/.well-known/oauth-authorization-server")
        .header(header::HOST, SECONDARY_HOST)
        .header(header::HOST, "other.example.com")
        .body(Body::empty())?;
    let result = response_json(call(&gateway, duplicate).await).await?;
    assert_eq!(result["issuer"], PRIMARY);
    Ok(())
}

#[tokio::test]
async fn https_hops_do_not_change_registered_callbacks_or_open_other_http_origins() -> Result<()> {
    let (_directory, app) = test_app()?;
    let gateway = service(&app);
    let challenge = pkce(&"v".repeat(43));
    for (redirect, targets) in [
        (CALLBACK, "https:"),
        (
            "http://127.0.0.1:9876/return",
            "http://127.0.0.1:9876 https:",
        ),
        (
            "http://localhost:9876/return",
            "http://localhost:9876 https:",
        ),
    ] {
        let client = dynamic_client(&gateway, redirect, "多跳回调测试").await?;
        let client_id = text(&client, "client_id")?;
        for destination in [
            redirect,
            "https://client.example.com/callback?existing=2",
            "https://second.example.com/finish",
            "http://127.0.0.1:9876/other",
            "http://127.0.0.1:9877/return",
        ] {
            let fields = authorization_fields(client_id, destination, &challenge, FIRST_ACCOUNT);
            let request = Request::get(format!("/oauth/authorize?{}", encoded(&fields)))
                .body(Body::empty())?;
            let page = call(&gateway, request).await;
            if destination != redirect {
                assert_eq!(page.status(), StatusCode::BAD_REQUEST);
                assert!(!page.headers().contains_key(header::LOCATION));
                assert_eq!(response_json(page).await?["error"], "invalid_redirect_uri");
                continue;
            }
            assert_eq!(page.status(), StatusCode::OK);
            assert_eq!(
                page.headers()["content-security-policy"].to_str()?,
                format!(
                    "default-src 'none'; form-action 'self' {targets}; frame-ancestors 'none'; base-uri 'none'"
                )
            );
            let html = String::from_utf8(to_bytes(page.into_body(), 32_768).await?.to_vec())?;
            assert!(html.contains(r#"<form method="post" action="/oauth/authorize">"#));
            assert!(!html.contains("formaction="));
        }
    }
    Ok(())
}

#[tokio::test]
async fn oauth_forms_through_public_gateway_use_secondary_ingress_and_default_refresh() -> Result<()>
{
    let (_directory, app) = test_app()?;
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    let gateway = public_gateway(&app)?;
    for endpoint in ["/oauth/register", "/oauth/token", "/oauth/revoke"] {
        let preflight = Request::builder()
            .method(Method::OPTIONS)
            .uri(endpoint)
            .header(header::HOST, SECONDARY_HOST)
            .header(header::ORIGIN, CLIENT_ORIGIN)
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "content-type")
            .body(Body::empty())?;
        browser_response(
            &call(&gateway, preflight).await,
            CLIENT_ORIGIN,
            StatusCode::NO_CONTENT,
        );
    }
    let registration = Request::post("/oauth/register")
        .header(header::HOST, SECONDARY_HOST)
        .header(header::ORIGIN, CLIENT_ORIGIN)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            json!({
                "redirect_uris": [CALLBACK], "token_endpoint_auth_method": "none"
            })
            .to_string(),
        ))?;
    let response = call(&gateway, registration).await;
    browser_response(&response, CLIENT_ORIGIN, StatusCode::CREATED);
    let client = response_json(response).await?;
    assert_eq!(
        client["grant_types"],
        json!(["authorization_code", "refresh_token"])
    );
    let client_id = text(&client, "client_id")?;
    let verifier = "w".repeat(43);
    let challenge = pkce(&verifier);
    let fields = authorization_fields(client_id, CALLBACK, &challenge, FIRST_ACCOUNT);
    let request = Request::get(format!("/oauth/authorize?{}", encoded(&fields)))
        .header(header::HOST, SECONDARY_HOST)
        .header(header::ORIGIN, CLIENT_ORIGIN)
        .body(Body::empty())?;
    let page = call(&gateway, request).await;
    assert_eq!(page.status(), StatusCode::OK);
    assert_eq!(page.headers()["referrer-policy"], "strict-origin");
    assert!(
        page.headers()["content-security-policy"]
            .to_str()?
            .contains("form-action 'self' https:;")
    );
    assert!(
        !page
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
    );
    let html = String::from_utf8(to_bytes(page.into_body(), 32_768).await?.to_vec())?;
    let approval = html
        .split_once("name=\"approval_id\" value=\"")
        .context("缺少审批表单")?
        .1
        .split_once('"')
        .context("缺少审批引用")?
        .0;
    let otp = otp(&app, FIRST_ACCOUNT)?;
    let approval_fields = [("approval_id", approval), ("otp", otp.as_str())];
    let opaque = browser_form(&gateway, "/oauth/authorize", "null", &approval_fields).await?;
    assert_eq!(opaque.status(), StatusCode::FORBIDDEN);
    let rejected = browser_form(
        &gateway,
        "/oauth/authorize",
        CLIENT_ORIGIN,
        &approval_fields,
    )
    .await?;
    assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
    let approved = browser_form(&gateway, "/oauth/authorize", SECONDARY, &approval_fields).await?;
    browser_response(&approved, SECONDARY, StatusCode::SEE_OTHER);
    assert_eq!(approved.headers()["referrer-policy"], "no-referrer");
    assert!(
        approved.headers()[header::LOCATION]
            .to_str()?
            .starts_with(&format!("{CALLBACK}&"))
    );
    let code = redirect_fields(&approved)?
        .remove("code")
        .context("缺少授权码")?;
    let resource = format!("{SECONDARY}/mcp");
    let mut exchange = code_fields(client_id, CALLBACK, &code, &verifier).to_vec();
    exchange.push(("resource", &resource));
    let issued = browser_form(&gateway, "/oauth/token", CLIENT_ORIGIN, &exchange).await?;
    browser_response(&issued, CLIENT_ORIGIN, StatusCode::OK);
    let initial = response_json(issued).await?;
    let refresh = text(&initial, "refresh_token")?;
    let response = browser_form(
        &gateway,
        "/oauth/token",
        CLIENT_ORIGIN,
        &[
            ("client_id", client_id),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh),
            ("resource", &resource),
        ],
    )
    .await?;
    browser_response(&response, CLIENT_ORIGIN, StatusCode::OK);
    let rotated = response_json(response).await?;
    let access = text(&rotated, "access_token")?;
    assert_eq!(authenticate(&app, access)?["scopes"], json!(["read"]));
    let response = browser_form(
        &gateway,
        "/oauth/revoke",
        CLIENT_ORIGIN,
        &[
            ("client_id", client_id),
            ("token", text(&rotated, "refresh_token")?),
        ],
    )
    .await?;
    browser_response(&response, CLIENT_ORIGIN, StatusCode::OK);
    assert!(authenticate(&app, access).is_err());
    Ok(())
}

#[tokio::test]
async fn expired_replay_record_is_pruned_without_revoking_the_live_grant() -> Result<()> {
    let (_directory, app) = test_app()?;
    account_fixture(&app, FIRST_ACCOUNT, "dot")?;
    let gateway = service(&app);
    let client = dynamic_client(&gateway, CALLBACK, "重放时限测试").await?;
    let client_id = text(&client, "client_id")?;
    let verifier = "k".repeat(43);
    let approval = otp(&app, FIRST_ACCOUNT)?;
    let code = authorization_code(
        &gateway,
        client_id,
        CALLBACK,
        FIRST_ACCOUNT,
        &approval,
        &verifier,
    )
    .await?;
    let exchange = code_fields(client_id, CALLBACK, &code, &verifier);
    let response = form_post(&gateway, "/oauth/token", &exchange).await?;
    assert_eq!(response.status(), StatusCode::OK);
    let issued = response_json(response).await?;
    let key = format!("oauth:code:{}", sha(&code));
    let fields: Fields = exchange
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
    app.write(|tx| {
        let record = tx.require(&key)?;
        let expiry = record["expires_at"].as_u64().context("未记录重放时限")?;
        assert!(expiry > now() && expiry <= now() + 120_000);
        let client = clients::client(tx, client_id)?.context("未找到测试客户端")?;
        let denied = grants::exchange(tx, &client, &fields, expiry)?;
        assert!(matches!(denied, Err(Failure::InvalidGrant)));
        assert!(tx.get(&key)?.is_none());
        assert!(tx.scan("oauth:code_expiry:")?.is_empty());
        Ok(())
    })?;
    assert!(authenticate(&app, text(&issued, "access_token")?).is_ok());
    Ok(())
}

#[tokio::test]
async fn registration_honors_only_the_trusted_tail_of_the_forwarding_chain() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let app = App::open(
        directory.path(),
        json!({
            "logical_ingress_urls": [PRIMARY],
            "oauth_trusted_proxy_ips": ["192.0.2.20", "192.0.2.21"],
            "oauth_forwarded_ip_header": "X-Forwarded-For",
        }),
    )?;
    let gateway = crate::gateway::public(app.clone());
    app.write(|tx| tx.put("oauth:rate_window", &json!(now() / 60_000 + 1)))?;
    let request = |peer: u8, chain: &str| -> Result<Request<Body>> {
        let mut request = Request::post("/oauth/register")
            .header(header::CONTENT_TYPE, "application/json")
            .header("x-forwarded-for", chain)
            .body(Body::from(
                json!({"redirect_uris":[CALLBACK], "token_endpoint_auth_method":"none"})
                    .to_string(),
            ))?;
        let address = SocketAddr::from((Ipv4Addr::new(192, 0, 2, peer), 43121));
        request.extensions_mut().insert(ConnectInfo(address));
        Ok(request)
    };
    for spoofed in 1..=12 {
        let chain = format!("192.0.2.{spoofed}, 192.0.2.22, 192.0.2.21");
        assert_eq!(
            call(&gateway, request(20, &chain)?).await.status(),
            StatusCode::CREATED
        );
    }
    let denied = call(&gateway, request(20, "192.0.2.22, ::ffff:192.0.2.21")?).await;
    assert_eq!(denied.status(), StatusCode::TOO_MANY_REQUESTS);
    let direct = call(&gateway, request(22, "192.0.2.23, 192.0.2.21")?).await;
    assert_eq!(direct.status(), StatusCode::TOO_MANY_REQUESTS);
    let fresh = call(&gateway, request(20, "192.0.2.23, 192.0.2.21")?).await;
    assert_eq!(fresh.status(), StatusCode::CREATED);
    Ok(())
}
