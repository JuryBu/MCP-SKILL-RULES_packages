use super::{
    CALLBACK, FIRST_ACCOUNT, account_fixture, authorization_fields, code_fields, form_post, otp,
    pkce, redirect_fields, refresh, response_json, service,
};
use crate::auth::{Failure, Fields, Outcome, TokenFailure, authenticate, clients, grants};
use crate::{App, now, sha, test_app, text, token};
use anyhow::{Context, Result};
use axum::{http::StatusCode, response::Response};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Barrier;

async fn issue_fixture(app: &App) -> Result<(String, Value)> {
    account_fixture(app, FIRST_ACCOUNT, "dot")?;
    let router = service(app);
    let registered = super::dynamic_client(&router, CALLBACK, "Refresh fixture").await?;
    let client_id = text(&registered, "client_id")?;
    let verifier = token();
    let challenge = pkce(&verifier);
    let approval = otp(app, FIRST_ACCOUNT)?;
    let mut fields = authorization_fields(client_id, CALLBACK, &challenge, FIRST_ACCOUNT).to_vec();
    fields.pop();
    fields.extend([("scope", "read work"), ("otp", &approval)]);
    let code = redirect_fields(&form_post(&router, "/oauth/authorize", &fields).await?)?
        .remove("code")
        .context("missing code")?;
    let response = form_post(
        &router,
        "/oauth/token",
        &code_fields(client_id, CALLBACK, &code, &verifier),
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let issued = response_json(response).await?;
    assert_eq!(issued["expires_in"], 7200);
    Ok((client_id.to_owned(), issued))
}

fn refresh_record(raw: &str) -> String {
    format!("oauth:refresh:{}", sha(raw))
}

fn grant_record(app: &App, raw: &str) -> Result<(String, Value)> {
    app.read(|tx| {
        let credential = tx.require(&refresh_record(raw))?;
        let key = format!("oauth:grant:{}", text(&credential, "grant_id")?);
        let record = tx.require(&key)?;
        Ok((key, record))
    })
}

fn rotate_at(
    app: &App,
    client_id: &str,
    raw: &str,
    extra: &[(&str, &str)],
    timestamp: u64,
) -> Result<Outcome<Value>> {
    let mut fields = Fields::from([
        ("grant_type".into(), "refresh_token".into()),
        ("refresh_token".into(), raw.to_owned()),
    ]);
    fields.extend(
        extra
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string())),
    );
    app.write(|tx| {
        let client = clients::client(tx, client_id)?.context("missing client")?;
        grants::exchange(tx, &client, &fields, timestamp)
    })
}

fn issued(outcome: Outcome<Value>) -> Result<Value> {
    outcome.map_err(|failure| anyhow::anyhow!("unexpected OAuth result: {failure:?}"))
}

async fn invalid_grant(response: Response, expected_reason: &str) -> Result<()> {
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let audit = response
        .extensions()
        .get::<TokenFailure>()
        .context("missing audit")?;
    assert_eq!(audit.reason, expected_reason);
    assert_eq!(audit.error, "invalid_grant");
    let payload = response_json(response).await?;
    assert_eq!(payload["error"], "invalid_grant");
    assert!(payload.get("access_token").is_none());
    assert!(payload.get("refresh_token").is_none());
    assert!(payload.get("expires_in").is_none());
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_http_refresh_issues_once_and_the_winner_remains_usable() -> Result<()> {
    let (_directory, app) = test_app()?;
    let (client_id, initial) = issue_fixture(&app).await?;
    let router = crate::gateway::public(app.clone());
    let raw = text(&initial, "refresh_token")?;
    let barrier = Arc::new(Barrier::new(2));
    let submit = || {
        let router = router.clone();
        let client_id = client_id.clone();
        let raw = raw.to_owned();
        let barrier = Arc::clone(&barrier);
        tokio::spawn(async move {
            barrier.wait().await;
            refresh(&router, &client_id, &raw).await
        })
    };
    let (first, second) = tokio::join!(submit(), submit());
    let (first, second) = (first??, second??);
    let (winner, duplicate) = if first.status() == StatusCode::OK {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(winner.status(), StatusCode::OK);
    invalid_grant(duplicate, "refresh_race").await?;
    let winner = response_json(winner).await?;
    assert_eq!(winner["expires_in"], 7200);
    assert!(authenticate(&app, text(&winner, "access_token")?).is_ok());
    assert!(grant_record(&app, raw)?.1["revoked_at"].is_null());
    app.read(|tx| {
        assert_eq!(tx.scan("oauth:access:")?.len(), 2);
        assert_eq!(tx.scan("oauth:refresh:")?.len(), 2);
        Ok(())
    })?;
    assert_eq!(
        refresh(&router, &client_id, text(&winner, "refresh_token")?)
            .await?
            .status(),
        StatusCode::OK
    );
    Ok(())
}

#[tokio::test]
async fn changing_to_an_authorized_scope_inside_the_window_does_not_revoke() -> Result<()> {
    let (_directory, app) = test_app()?;
    let (client_id, initial) = issue_fixture(&app).await?;
    let raw = text(&initial, "refresh_token")?;
    let (_, grant) = grant_record(&app, raw)?;
    let bound_resource = text(&grant, "resource")?;
    let timestamp = now();
    let winner = issued(rotate_at(&app, &client_id, raw, &[], timestamp)?)?;
    assert_eq!(winner["scope"], "read work");
    let last_inside = timestamp + grants::REFRESH_RACE_WINDOW_MS - 1;
    let account_key = format!("acct:{FIRST_ACCOUNT}");
    let account = app.read(|tx| tx.require(&account_key))?;
    app.write(|tx| {
        let mut unreadable = account.clone();
        unreadable["scopes"] = json!("not a scope list");
        tx.put(&account_key, &unreadable)
    })?;
    for scope in ["work read", "read"] {
        assert_eq!(
            rotate_at(
                &app,
                &client_id,
                raw,
                &[("scope", scope), ("resource", bound_resource)],
                last_inside,
            )?,
            Err(Failure::RefreshRace)
        );
    }
    assert!(grant_record(&app, raw)?.1["revoked_at"].is_null());
    app.write(|tx| tx.put(&account_key, &account))?;
    assert!(authenticate(&app, text(&winner, "access_token")?).is_ok());
    app.read(|tx| {
        assert_eq!(tx.scan("oauth:access:")?.len(), 2);
        assert_eq!(tx.scan("oauth:refresh:")?.len(), 2);
        Ok(())
    })
}

#[tokio::test]
async fn unapproved_scope_or_wrong_resource_still_revokes_on_replay() -> Result<()> {
    let cases = [
        ("scope", "read subscribe", Failure::InvalidScope),
        (
            "resource",
            "https://unrelated.example.com/mcp",
            Failure::InvalidTarget,
        ),
    ];
    for (changed_key, changed_value, expected) in cases {
        let (_directory, app) = test_app()?;
        let (client_id, initial) = issue_fixture(&app).await?;
        let raw = text(&initial, "refresh_token")?;
        let timestamp = now();
        let changed = [(changed_key, changed_value)];
        assert_eq!(
            rotate_at(&app, &client_id, raw, &changed, timestamp)?,
            Err(expected)
        );
        let winner = issued(rotate_at(&app, &client_id, raw, &[], timestamp)?)?;
        let last_inside = timestamp + grants::REFRESH_RACE_WINDOW_MS - 1;
        let access = text(&winner, "access_token")?;
        assert!(authenticate(&app, access).is_ok());
        assert_eq!(
            rotate_at(&app, &client_id, raw, &changed, last_inside)?,
            Err(Failure::RefreshReplay)
        );
        assert!(authenticate(&app, access).is_err());
        assert_eq!(grant_record(&app, raw)?.1["revoked_at"], last_inside);
    }
    Ok(())
}

#[tokio::test]
async fn exact_deadline_older_generation_and_clock_regression_still_revoke() -> Result<()> {
    for (age, rotate_again) in [
        (Some(grants::REFRESH_RACE_WINDOW_MS), false),
        (Some(2), true),
        (None, false),
    ] {
        let (_directory, app) = test_app()?;
        let (client_id, initial) = issue_fixture(&app).await?;
        let raw = text(&initial, "refresh_token")?;
        let timestamp = now();
        let mut active = issued(rotate_at(&app, &client_id, raw, &[], timestamp)?)?;
        if rotate_again {
            let predecessor = text(&active, "refresh_token")?;
            let successor = issued(rotate_at(
                &app,
                &client_id,
                predecessor,
                &[],
                timestamp + 1,
            )?)?;
            assert_eq!(
                rotate_at(&app, &client_id, predecessor, &[], timestamp + 2)?,
                Err(Failure::RefreshRace)
            );
            active = successor;
        }
        let replay_at = age.map_or(timestamp - 1, |age| timestamp + age);
        assert_eq!(
            rotate_at(&app, &client_id, raw, &[], replay_at)?,
            Err(Failure::RefreshReplay)
        );
        let access = text(&active, "access_token")?;
        assert!(authenticate(&app, access).is_err());
        assert_eq!(
            rotate_at(
                &app,
                &client_id,
                text(&active, "refresh_token")?,
                &[],
                timestamp + 16_000,
            )?,
            Err(Failure::RefreshRevoked)
        );
        assert_eq!(grant_record(&app, raw)?.1["revoked_at"], replay_at);
    }
    Ok(())
}

#[tokio::test]
async fn duplicate_inside_window_cannot_revive_an_explicitly_revoked_grant() -> Result<()> {
    let (_directory, app) = test_app()?;
    let (client_id, initial) = issue_fixture(&app).await?;
    let raw = text(&initial, "refresh_token")?;
    let timestamp = now();
    let active = issued(rotate_at(&app, &client_id, raw, &[], timestamp)?)?;
    let successor = text(&active, "refresh_token")?;
    let revoke_at = timestamp + 1;
    app.write(|tx| {
        let client = clients::client(tx, &client_id)?.context("missing client")?;
        let fields = Fields::from([("token".into(), successor.to_owned())]);
        assert_eq!(grants::revoke(tx, &client, &fields, revoke_at)?, Ok(()));
        Ok(())
    })?;
    let router = service(&app);
    invalid_grant(refresh(&router, &client_id, raw).await?, "refresh_revoked").await?;
    invalid_grant(
        refresh(&router, &client_id, successor).await?,
        "refresh_revoked",
    )
    .await?;
    assert!(authenticate(&app, text(&active, "access_token")?).is_err());
    assert_eq!(grant_record(&app, raw)?.1["revoked_at"], revoke_at);
    Ok(())
}

#[tokio::test]
async fn legacy_records_reopen_without_migration_or_inferred_predecessor() -> Result<()> {
    let (directory, app) = test_app()?;
    let config = app.config.as_ref().clone();
    let (client_id, initial) = issue_fixture(&app).await?;
    let raw = text(&initial, "refresh_token")?;
    let old_access_key = format!("oauth:access:{}", sha(text(&initial, "access_token")?));
    let timestamp = now();
    let grant_expiry = timestamp + 420_000;
    let old_access_expiry = timestamp + 900_000;
    let (grant_key, mut legacy_grant) = grant_record(&app, raw)?;
    assert!(legacy_grant.get("previous_refresh_hash").is_none());
    legacy_grant["expires_at"] = json!(grant_expiry);
    app.write(|tx| {
        let mut old_access = tx.require(&old_access_key)?;
        old_access["expires_at"] = json!(old_access_expiry);
        tx.put(&old_access_key, &old_access)?;
        tx.put(&grant_key, &legacy_grant)
    })?;
    drop(app);

    let app = App::open(directory.path(), config.clone())?;
    assert_eq!(grant_record(&app, raw)?.1, legacy_grant);
    let winner = issued(rotate_at(&app, &client_id, raw, &[], timestamp)?)?;
    assert_eq!(winner["expires_in"], 420);
    assert_eq!(
        app.read(|tx| tx.require(&old_access_key))?["expires_at"],
        old_access_expiry
    );
    assert_eq!(
        grant_record(&app, raw)?.1["previous_refresh_hash"],
        sha(raw)
    );
    let successor = text(&winner, "refresh_token")?;
    assert_eq!(
        app.read(|tx| tx.require(&refresh_record(successor)))?["expires_at"],
        grant_expiry
    );
    drop(app);

    let app = App::open(directory.path(), config.clone())?;
    assert_eq!(
        rotate_at(&app, &client_id, raw, &[], timestamp + 1)?,
        Err(Failure::RefreshRace)
    );
    app.write(|tx| {
        let mut old_shape = tx.require(&grant_key)?;
        let record = old_shape.as_object_mut().context("invalid grant shape")?;
        assert!(record.remove("previous_refresh_hash").is_some());
        tx.put(&grant_key, &old_shape)
    })?;
    drop(app);

    let app = App::open(directory.path(), config)?;
    assert_eq!(
        rotate_at(&app, &client_id, raw, &[], timestamp + 2)?,
        Err(Failure::RefreshReplay)
    );
    assert!(authenticate(&app, text(&winner, "access_token")?).is_err());
    assert_eq!(grant_record(&app, raw)?.1["revoked_at"], timestamp + 2);
    Ok(())
}
