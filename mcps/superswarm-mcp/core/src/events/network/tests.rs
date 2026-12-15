use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};

const ENDPOINT: &str = "https://callback.example.com/hooks?source=swarm";

#[test]
fn proxy_requires_secure_resolution_and_honors_optional_exact_hosts() -> Result<()> {
    let endpoint = callback_url(ENDPOINT)?;
    let mut config = serde_json::json!({"webhook_proxy": "http://127.0.0.1:8080"});
    let mut settings = Settings::read(&config)?;
    assert!(settings.doh_via_proxy);
    assert_eq!(
        settings.doh.as_ref().map(Url::as_str),
        Some(DEFAULT_DOH_URL)
    );
    settings.allow_callback(&endpoint)?;
    assert_eq!(
        settings.allow_callback(&callback_url("https://8.8.8.8/")?),
        Err(CallbackError::InvalidUrl)
    );
    settings.doh = None;
    assert_eq!(
        settings.allow_callback(&endpoint),
        Err(CallbackError::DnsFailed)
    );
    config["doh_via_proxy"] = serde_json::json!(false);
    assert!(!Settings::read(&config)?.doh_via_proxy);
    config["webhook_proxy_allowed_hosts"] = serde_json::json!([]);
    assert_eq!(
        Settings::read(&config)?.allow_callback(&endpoint),
        Err(CallbackError::InvalidUrl)
    );
    config["webhook_proxy_allowed_hosts"] = serde_json::json!(["callback.example.com"]);
    Settings::read(&config)?.allow_callback(&endpoint)?;
    let child = callback_url("https://child.callback.example.com/hooks")?;
    assert_eq!(
        Settings::read(&config)?.allow_callback(&child),
        Err(CallbackError::InvalidUrl)
    );
    config["webhook_proxy_allowed_hosts"] = serde_json::json!(["*.example.com"]);
    assert!(matches!(
        Settings::read(&config),
        Err(CallbackError::InvalidUrl)
    ));
    config["webhook_proxy_allowed_hosts"] = Value::Null;
    assert!(matches!(
        Settings::read(&config),
        Err(CallbackError::InvalidUrl)
    ));
    Ok(())
}

#[tokio::test]
async fn proxy_cannot_fall_back_to_the_system_resolver_or_dial_partially_valid_sets() -> Result<()>
{
    let config = serde_json::json!({"webhook_proxy": "http://127.0.0.1:8080"});
    let mut settings = Settings::read(&config)?;
    let endpoint = callback_url(ENDPOINT)?;
    settings.doh = None;
    assert_eq!(
        settings.target_addresses(&endpoint).await,
        Err(CallbackError::DnsFailed)
    );
    let invalid: SocketAddr = "198.19.0.1:443".parse()?;
    let public: SocketAddr = "8.8.8.8:443".parse()?;
    assert!(matches!(
        connect_pinned(&endpoint, &[public, invalid], settings.proxy.as_ref()).await,
        Err(CallbackError::NonPublicAddress)
    ));
    for bad in [
        serde_json::json!({"webhook_proxy": "socks5://127.0.0.1:8080"}),
        serde_json::json!({"webhook_proxy": "http://127.0.0.1:8080", "doh_url": "http://resolver.example.com"}),
        serde_json::json!({"webhook_proxy": "http://127.0.0.1:8080", "doh_url": "https://198.19.0.1/dns-query"}),
        serde_json::json!({"doh_via_proxy": true}),
    ] {
        assert!(Settings::read(&bad).is_err());
    }
    Ok(())
}

#[test]
fn url_guard_rejects_invalid_origins_and_special_addresses() {
    for raw in [
        "http://callback.example.com/hook",
        "https:/callback.example.com/hook",
        "https:///callback.example.com/hook",
        "https://@callback.example.com/hook",
        "https://callback.example.com:444/hook",
        "https://callback.example.com/hook#",
        "https://callback.example.com/a\\b",
        "https://callback.example.com/a b",
        "https://callback.example.com/a\nb",
    ] {
        assert_eq!(callback_url(raw), Err(CallbackError::InvalidUrl));
    }
    for raw in [
        "https://localhost/hook",
        "https://service.local./hook",
        "https://service.home.arpa/hook",
        "https://0.0.0.0/hook",
        "https://127.0.0.1/hook",
        "https://10.0.0.1/hook",
        "https://100.100.100.1/hook",
        "https://169.254.1.1/hook",
        "https://172.16.0.1/hook",
        "https://192.168.0.1/hook",
        "https://198.19.0.10/hook",
        "https://198.51.100.1/hook",
        "https://239.1.1.1/hook",
        "https://[::ffff:8.8.8.8]/hook",
        "https://[fc00::1]/hook",
        "https://[fe80::1]/hook",
        "https://[2001:db8::1]/hook",
        "https://[3fff::1]/hook",
    ] {
        assert_eq!(callback_url(raw), Err(CallbackError::NonPublicAddress));
    }
    assert!(callback_url("https://callback.example.com:443/hook?ok=1").is_ok());
}

#[test]
fn address_policy_rejects_fakeip_and_mixed_results_even_when_public_is_first() {
    let ipv4: IpAddr = "8.8.8.8".parse().unwrap();
    let ipv6: IpAddr = "2606:4700:4700::1001".parse().unwrap();
    let fake: IpAddr = "198.19.0.7".parse().unwrap();
    assert_eq!(
        checked_addresses([fake]),
        Err(CallbackError::NonPublicAddress)
    );
    assert_eq!(
        checked_addresses([ipv4, fake]),
        Err(CallbackError::NonPublicAddress)
    );
    assert_eq!(checked_addresses([]), Err(CallbackError::DnsFailed));
    assert_eq!(
        checked_addresses([ipv6, ipv4, ipv4]).unwrap(),
        vec![SocketAddr::new(ipv4, 443), SocketAddr::new(ipv6, 443)],
    );
}

async fn request_head(stream: &mut DuplexStream) -> std::io::Result<String> {
    let mut request = Vec::new();
    while !request.ends_with(b"\r\n\r\n") && request.len() < 4096 {
        request.push(stream.read_u8().await?);
    }
    Ok(String::from_utf8_lossy(&request).into_owned())
}

#[tokio::test]
async fn proxy_wire_connects_to_pin_and_keeps_callback_tls_identity() -> Result<()> {
    let (client, mut proxy) = tokio::io::duplex(1024);
    let address: SocketAddr = "8.8.8.8:443".parse()?;
    let endpoint = callback_url(ENDPOINT)?;
    let server = async {
        let received = request_head(&mut proxy).await?;
        assert!(received.starts_with("CONNECT 8.8.8.8:443 HTTP/1.1\r\n"));
        assert!(!received.contains("callback.example.com"));
        proxy
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        Ok::<_, anyhow::Error>(())
    };
    let (connected, served) = timeout(Duration::from_secs(2), async {
        tokio::join!(connect_tunnel(Box::new(client), address), server)
    })
    .await?;
    served?;
    connected?;
    assert!(
        matches!(tls_server(&endpoint)?, ServerName::DnsName(name) if name.as_ref() == "callback.example.com")
    );
    let private: SocketAddr = "198.19.0.9:443".parse()?;
    assert_eq!(
        tunnel_authority(private),
        Err(CallbackError::NonPublicAddress)
    );
    Ok(())
}

async fn scripted_response(response: Vec<u8>) -> NetResult<Reply> {
    let (client, mut server) = tokio::io::duplex(4096);
    let endpoint = callback_url(ENDPOINT)?;
    let scripted = tokio::spawn(async move {
        let request = request_head(&mut server).await.unwrap();
        assert!(request.starts_with("POST /hooks?source=swarm HTTP/1.1\r\n"));
        let _ = server.write_all(&response).await;
    });
    let result = timeout(
        Duration::from_secs(2),
        exchange(
            Box::new(client),
            &endpoint,
            Method::POST,
            HeaderMap::new(),
            Vec::new(),
            BODY_LIMIT,
        ),
    )
    .await;
    scripted.abort();
    let joined = scripted.await;
    if let Err(error) = joined {
        assert!(!error.is_panic(), "内存回调服务收到了错误的 HTTP 请求");
    }
    result.map_err(|_| CallbackError::Timeout)?
}

#[tokio::test]
async fn redirect_responses_are_not_followed_and_success_body_has_a_hard_cap() -> Result<()> {
    let redirected = scripted_response(
        b"HTTP/1.1 302 Found\r\nLocation: https://denied.invalid/no-request\r\nContent-Length: 0\r\n\r\n".to_vec()
    ).await?;
    assert_eq!(redirected.status, StatusCode::FOUND);
    let oversized = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
        BODY_LIMIT + 1
    );
    let result = scripted_response(oversized.into_bytes()).await;
    assert!(matches!(result, Err(CallbackError::ResponseTooLarge)));
    let mut chunked = format!(
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n",
        BODY_LIMIT + 1
    )
    .into_bytes();
    chunked.extend(vec![b'0'; BODY_LIMIT + 1]);
    chunked.extend_from_slice(b"\r\n0\r\n\r\n");
    assert!(matches!(
        scripted_response(chunked).await,
        Err(CallbackError::ResponseTooLarge)
    ));
    Ok(())
}

fn discovery_endpoint() -> NetResult<Url> {
    discovery_url(
        "https://gateway.example.com",
        &["https://gateway.example.com/".into()],
    )
}

#[test]
fn probe_accepts_only_an_exact_configured_https_origin() -> Result<()> {
    let configured = vec!["https://gateway.example.com".to_owned()];
    assert_eq!(discovery_endpoint()?.path(), DISCOVERY_PATH);
    for raw in [
        "https://other.example.com",
        "https://child.gateway.example.com",
        "https://gateway.example.com/mcp",
        "https://gateway.example.com/path/..",
        "https://gateway.example.com/?query",
        "https://gateway.example.com/#fragment",
        "https://gateway.example.com:8080",
        "https://8.8.8.8/",
        "http://gateway.example.com",
    ] {
        assert!(discovery_url(raw, &configured).is_err());
    }
    assert!(ingress_origin("https://8.8.8.8/").is_err());
    Ok(())
}

async fn scripted_discovery(status: &str, body: &str) -> Result<bool> {
    let (client, mut server) = tokio::io::duplex(DISCOVERY_LIMIT * 2);
    let endpoint = discovery_endpoint()?;
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len(),
    );
    let serve = async move {
        let request = request_head(&mut server).await?;
        assert!(request.starts_with("GET /.well-known/oauth-protected-resource HTTP/1.1\r\n"));
        let head = request.to_ascii_lowercase();
        assert!(head.contains("\r\nhost: gateway.example.com\r\n"));
        assert!(
            !head.contains("authorization:")
                && !head.contains("webhook-")
                && !head.contains("cookie:")
        );
        server.write_all(response.as_bytes()).await
    };
    let (served, checked) = timeout(Duration::from_secs(2), async {
        tokio::join!(serve, discover(Box::new(client), &endpoint))
    })
    .await?;
    served?;
    Ok(checked?)
}

#[tokio::test]
async fn discovery_uses_anonymous_get_and_requires_the_matching_ingress() -> Result<()> {
    let good = r#"{"resource":"https://gateway.example.com/mcp","authorization_servers":["https://gateway.example.com"]}"#;
    assert!(scripted_discovery("200 OK", good).await?);
    assert!(!scripted_discovery("302 Found", good).await?);
    assert!(!scripted_discovery("200 OK", "not-json").await?);
    let too_large = " ".repeat(DISCOVERY_LIMIT + 1);
    let failure = scripted_discovery("200 OK", &too_large).await.unwrap_err();
    assert_eq!(failure.to_string(), "response_too_large");
    let other_resource = good.replacen("gateway.example.com", "other.example.com", 1);
    assert!(!scripted_discovery("200 OK", &other_resource).await?);
    let other_server = good.replace("gateway.example.com\"", "other.example.com\"");
    assert!(!scripted_discovery("200 OK", &other_server).await?);
    Ok(())
}
