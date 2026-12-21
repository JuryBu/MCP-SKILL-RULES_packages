use super::*;
use axum::http::StatusCode;

mod resubscribe;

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
            persist_verified(verify_app, &spec, &[34; 32], DEFAULT_TTL_MS, None)?;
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

#[tokio::test]
async fn slot_subscription_health_reports_absent_invalid_live_and_expired_states() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let other = account(&app, "dot-b")?;

    let long_invalid = "a".repeat(97);
    for invalid in ["", "dot-a:task.available", "dot a", long_invalid.as_str()] {
        let health = app.read(|tx| slot_subscription_health(tx, invalid, now()))?;
        assert_eq!(
            health,
            json!({"live": false, "active_count": 0, "expires_at": null})
        );
    }

    for slot in ["dot-a", "dot-missing"] {
        let health = app.read(|tx| slot_subscription_health(tx, slot, now()))?;
        assert_eq!(
            health,
            json!({"live": false, "active_count": 0, "expires_at": null})
        );
    }

    let mut updated_only = params(11);
    updated_only["name"] = json!("task.updated");
    subscribe(&app, &principal, &updated_only, echo).await?;
    subscribe(&app, &other, &params(23), echo).await?;
    assert_eq!(
        app.read(|tx| slot_subscription_health(tx, "dot-a", now()))?,
        json!({"live": false, "active_count": 0, "expires_at": null})
    );

    let secret_raw = format!("whsec_{}", STANDARD.encode([17; 32]));
    let first_reply = subscribe(&app, &principal, &params(17), echo).await?;
    let first_id = first_reply["id"].as_str().unwrap();
    let first_sub = app.read(|tx| read_subscription(tx, first_id))?.unwrap();

    let live_one =
        app.read(|tx| slot_subscription_health(tx, "dot-a", first_sub.expires_at - 1))?;
    assert_eq!(
        live_one,
        json!({
            "live": true,
            "active_count": 1,
            "expires_at": first_sub.expires_at
        })
    );
    let serialized = live_one.to_string();
    assert!(!serialized.contains(CALLBACK));
    assert!(!serialized.contains("callback.example.com"));
    assert!(!serialized.contains("whsec_"));
    assert!(!serialized.contains(&secret_raw));
    assert!(!serialized.contains(&first_sub.sealed_key));
    assert!(!serialized.contains(first_id));

    for field in ["enabled", "scopes", "queue"] {
        let mut changed = principal.clone();
        changed[field] = match field {
            "enabled" => json!(false),
            "scopes" => json!(["work"]),
            _ => json!("different-queue"),
        };
        app.write(|tx| tx.put("acct:dot-a", &changed))?;
        let health = app.read(|tx| slot_subscription_health(tx, "dot-a", now()))?;
        assert_eq!(
            health,
            json!({"live":false,"active_count":0,"expires_at":null})
        );
    }
    app.write(|tx| tx.put("acct:dot-a", &principal))?;
    assert_eq!(
        app.read(|tx| slot_subscription_health(tx, "dot-a", now()))?,
        live_one
    );

    let mut second_request = params(34);
    second_request["delivery"]["url"] = json!("https://callback-second.example.com/events");
    second_request["ttlMs"] = json!(60_000);
    let second_reply = subscribe(&app, &principal, &second_request, echo).await?;
    let second_id = second_reply["id"].as_str().unwrap();
    let second_sub = app.read(|tx| read_subscription(tx, second_id))?.unwrap();
    assert!(second_sub.expires_at < first_sub.expires_at);

    assert_eq!(
        app.read(|tx| slot_subscription_health(tx, "dot-a", second_sub.expires_at - 1))?,
        json!({
            "live": true,
            "active_count": 2,
            "expires_at": first_sub.expires_at
        })
    );
    assert_eq!(
        app.read(|tx| slot_subscription_health(tx, "dot-a", second_sub.expires_at))?,
        json!({
            "live": true,
            "active_count": 1,
            "expires_at": first_sub.expires_at
        })
    );

    for expired_stamp in [first_sub.expires_at, first_sub.expires_at + 1] {
        let expired = app.read(|tx| slot_subscription_health(tx, "dot-a", expired_stamp))?;
        assert_eq!(
            expired,
            json!({"live": false, "active_count": 0, "expires_at": null})
        );
        let serialized = expired.to_string();
        assert!(!serialized.contains(CALLBACK));
        assert!(!serialized.contains("whsec_"));
    }
    assert_eq!(
        app.read(|tx| tx.scan(&route_prefix("dot-a", EventKind::Available)))?
            .len(),
        2
    );
    Ok(())
}

#[tokio::test]
async fn slot_subscription_health_turns_false_after_http_410_deactivation() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let reply = subscribe(&app, &principal, &params(17), echo).await?;
    let id = reply["id"].as_str().unwrap();
    let sub = app.read(|tx| read_subscription(tx, id))?.unwrap();
    let active_stamp = sub.expires_at - 1;

    assert_eq!(
        app.read(|tx| slot_subscription_health(tx, "dot-a", active_stamp))?,
        json!({
            "live": true,
            "active_count": 1,
            "expires_at": sub.expires_at
        })
    );

    app.write(|tx| {
        tx.save_task(&json!({
            "id": "task_410_health",
            "slot_id": "dot-a",
            "provider": "dot",
            "queue": QUEUE,
            "revision": 1,
            "internal_phase": "queued",
            "message_seq": 0,
            "prompt": "not-in-health",
            "instructions": "not-in-health",
            "lease_token": "synthetic"
        }))
    })?;
    outbox::deliver_http_410_for_test(&app)?;

    let deactivated = app.read(|tx| read_subscription(tx, id))?.unwrap();
    assert!(!deactivated.active);
    let after_410 = app.read(|tx| slot_subscription_health(tx, "dot-a", active_stamp))?;
    assert_eq!(
        after_410,
        json!({"live": false, "active_count": 0, "expires_at": null})
    );
    let serialized = after_410.to_string();
    assert!(!serialized.contains(CALLBACK));
    assert!(!serialized.contains("whsec_"));
    assert!(!serialized.contains(&deactivated.sealed_key));

    app.write(|tx| {
        tx.put(
            &format!("{}{}", route_prefix("dot-a", EventKind::Available), id),
            &Value::Null,
        )
    })?;
    assert_eq!(
        app.read(|tx| slot_subscription_health(tx, "dot-a", active_stamp))?,
        json!({"live": false, "active_count": 0, "expires_at": null})
    );
    Ok(())
}
