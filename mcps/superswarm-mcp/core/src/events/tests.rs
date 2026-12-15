use super::*;
use axum::http::StatusCode;

pub(super) const CALLBACK: &str = "https://callback.example.com/events";
pub(super) const QUEUE: &str = "shared-queue";

pub(super) fn account(app: &App, principal_id: &str) -> Result<Value> {
    let account = json!({
        "principal_id": principal_id,
        "provider": "dot",
        "queue": QUEUE,
        "enabled": true,
        "scopes": ["read", "work", "subscribe"],
        "soft_cap": 1,
        "hard_cap": 1,
        "cooldown_until": 0
    });
    app.write(|tx| tx.put(&format!("acct:{principal_id}"), &account))?;
    Ok(account)
}

pub(super) fn params(fill: u8) -> Value {
    json!({
        "name": "task.available",
        "arguments": {"queue": QUEUE},
        "delivery": {
            "mode": "webhook",
            "url": CALLBACK,
            "secret": format!("whsec_{}", STANDARD.encode([fill; 32]))
        },
        "ttlMs": DEFAULT_TTL_MS,
        "cursor": null
    })
}

fn mock_reply(status: StatusCode, body: Vec<u8>) -> network::Reply {
    network::Reply {
        status,
        body,
        content_type: Some("application/json".into()),
    }
}

pub(super) async fn echo(
    _endpoint: Url,
    headers: HeaderMap,
    body: Vec<u8>,
) -> Result<network::Reply> {
    assert_eq!(headers["content-type"], "application/json");
    assert!(headers["webhook-id"].to_str()?.starts_with("verify_"));
    assert!(headers["webhook-signature"].to_str()?.starts_with("v1,"));
    assert!(
        headers["x-mcp-subscription-id"]
            .to_str()?
            .starts_with("sub_")
    );
    let request: Value = serde_json::from_slice(&body)?;
    assert_eq!(request["type"], "verification");
    assert_eq!(request["challenge"].as_str().unwrap().len(), 43);
    Ok(mock_reply(
        StatusCode::OK,
        serde_json::to_vec(&json!({"challenge": request["challenge"]}))?,
    ))
}

#[test]
fn deterministic_id_and_dual_signature_match_independent_fixtures() -> Result<()> {
    assert_eq!(
        sub_id("dot-a", EventKind::Available, QUEUE, CALLBACK)?,
        "sub_6fc56207a77ff8de2c08dbca6733f91648c22827",
    );
    let headers = signature_headers(
        &[17; 32],
        Some(&[34; 32]),
        "sub_6fc56207a77ff8de2c08dbca6733f91648c22827",
        "verify_0123456789abcdef0123456789abcdef",
        1_797_367_207_999,
        br#"{"challenge":"sample","type":"verification"}"#,
    )?;
    assert_eq!(headers["webhook-timestamp"], "1797367207");
    assert_eq!(
        headers["webhook-signature"],
        "v1,qlIrEZTORBbZZoOk7Wdy9QbJprxTmj2nMsM8QsspfW8= v1,PS1twZK1NhL+pyTdBNyqrHJUawNJYA6aO3GXFTtSGxo=",
    );
    for length in [23, 65] {
        let invalid = format!("whsec_{}", STANDARD.encode(vec![17; length]));
        assert!(decode_key(&invalid).is_err());
    }
    for length in [24, 64] {
        let valid = format!("whsec_{}", STANDARD.encode(vec![17; length]));
        assert_eq!(decode_key(&valid)?.len(), length);
    }
    Ok(())
}

#[tokio::test]
async fn scopes_strict_queue_shape_cursor_and_meta() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let mut readonly = principal.clone();
    readonly["scopes"] = json!(["read", "subscribe"]);
    let listed = rpc(&app, &readonly, "events/list", &json!({"_meta": {}})).await?;
    let events = listed["events"].as_array().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["name"], "task.updated");
    assert_eq!(events[0]["delivery"], json!(["webhook"]));
    assert_eq!(events[0]["inputSchema"]["additionalProperties"], false);
    let invalid = rpc(&app, &principal, "events/list", &json!({"_meta": "no"}))
        .await
        .unwrap_err();
    assert_eq!(invalid.to_string(), "invalid_params");
    for invalid in [
        ("arguments", json!({"queue": "another-queue"})),
        ("arguments", json!({"queue": QUEUE, "extra": true})),
        ("cursor", json!("unsupported")),
    ] {
        let mut request = params(17);
        request[invalid.0] = invalid.1;
        let result = subscribe(&app, &principal, &request, |_, _, _| async {
            panic!("无效订阅不得进行回调验证");
        })
        .await;
        assert_eq!(result.unwrap_err().to_string(), "invalid_params");
    }
    Ok(())
}

#[tokio::test]
async fn failed_challenge_and_lost_scope_do_not_persist() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let request = params(17);
    let bad = subscribe(&app, &principal, &request, |_, _, _| async {
        Ok(mock_reply(
            StatusCode::OK,
            br#"{"challenge":"wrong"}"#.to_vec(),
        ))
    })
    .await
    .unwrap_err();
    assert_eq!(bad.to_string(), "challenge_failed");
    assert!(app.read(|tx| tx.scan("subscription:"))?.is_empty());
    let verifier_app = &app;
    let revoked = subscribe(
        &app,
        &principal,
        &request,
        |url, headers, body| async move {
            verifier_app.write(|tx| {
                let mut stored = tx.require("acct:dot-a")?;
                stored["scopes"] = json!(["read", "subscribe"]);
                tx.put("acct:dot-a", &stored)
            })?;
            echo(url, headers, body).await
        },
    )
    .await
    .unwrap_err();
    assert_eq!(revoked.to_string(), "invalid_params");
    assert!(app.read(|tx| tx.scan("subscription:"))?.is_empty());
    Ok(())
}

#[tokio::test]
async fn refresh_rechecks_secret_and_rotation_preserves_latest_key() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let mut request = params(17);
    request["ttlMs"] = json!(0);
    request["_meta"] = json!({"opaque": "not-in-sub-id"});
    let initial = subscribe(&app, &principal, &request, echo).await?;
    let id = initial["id"].as_str().unwrap();
    let first = app.read(|tx| read_subscription(tx, id))?.unwrap();
    assert_eq!(first.expires_at - first.verified_at, 1000);
    assert!(initial["refreshBefore"].as_str().unwrap().ends_with('Z'));
    assert_eq!(initial["cursor"], Value::Null);
    assert_eq!(initial["truncated"], false);
    app.write(|tx| {
        let mut first = read_subscription(tx, id)?.unwrap();
        first.expires_at = now() + 30_000;
        save_subscription(tx, &first)
    })?;
    let refreshed = subscribe(&app, &principal, &params(17), |_, _, _| async {
        panic!("窗口内相同密钥必须命中验证缓存");
    })
    .await?;
    assert_eq!(refreshed["id"], id);
    let verify_app = &app;
    let verify_principal = &principal;
    subscribe(
        &app,
        &principal,
        &params(51),
        |url, headers, body| async move {
            let other = params(34);
            let spec = parse_spec(verify_principal, &other)?;
            persist_verified(verify_app, &spec, &[34; 32], DEFAULT_TTL_MS)?;
            echo(url, headers, body).await
        },
    )
    .await?;
    let rotated = app.read(|tx| read_subscription(tx, id))?.unwrap();
    let previous = rotated.previous_key.unwrap();
    assert_eq!(opened_key(&app, &rotated.sealed_key)?.as_slice(), &[51; 32]);
    assert_eq!(opened_key(&app, &previous.sealed)?.as_slice(), &[34; 32]);
    assert_eq!(previous.until - rotated.verified_at, KEY_WINDOW_MS);
    assert_eq!(rotated.generation, first.generation);
    Ok(())
}
