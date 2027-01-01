use super::*;
use crate::lifecycle::maintain_with_clock;
use std::sync::{Arc, Barrier};

fn fixture() -> Result<(tempfile::TempDir, App, u64)> {
    let root = tempfile::tempdir()?;
    let config = json!({
        "dot_wake":{"enabled":true,"slots":["alpha"],"command":"missing-isolated-wake-tool",
            "args":["{slot}","{reason}"]},
        "logical_ingress_urls":["https://gateway.example.com"]
    });
    let app = App::open(root.path(), config)?;
    let at = now();
    app.write(|tx| {
        tx.put(
            "acct:alpha",
            &json!({
                "principal_id":"alpha","provider":"dot","enabled":true,"queue":"alpha_q",
                "scopes":["read","work","subscribe"],"hard_cap":2,"soft_cap":1,"models":["demo"]
            }),
        )?;
        route(tx, "expired", "alpha_q", at - SUBSCRIPTION_GRACE_MS)
    })?;
    Ok((root, app, at))
}

fn route(tx: &mut Tx<'_>, id: &str, queue: &str, expires: u64) -> Result<()> {
    tx.put(
        &format!("event_route:alpha:task.available:{id}"),
        &Value::Null,
    )?;
    tx.put(
        &format!("subscription:{id}"),
        &json!({
            "id":id,"principal_id":"alpha","provider":"dot","queue":queue,
            "tenant":"default","kind":"task.available","active":true,
            "url":"https://callback.example.com/events","sealed_key":"fixture",
            "generation":"first","expires_at":expires,"verified_at":expires-800_000
        }),
    )
}

fn claim(app: &App, reason: &str, at: u64) -> Result<Option<WakeCommand>> {
    app.write(|tx| claim_if_due(tx, &app.config, "alpha", reason, at))
}

fn latest(app: &App) -> Result<Value> {
    app.read(|tx| tx.require(&attempt_key("alpha")))
}

#[test]
fn idle_maintenance_checks_natural_expiry_but_not_an_empty_unbound_account() -> Result<()> {
    let (_root, app, at) = fixture()?;
    app.write(|tx| {
        route(tx, "unrelated", "other_q", at + 20_000)?;
        assert!(events::slot_available_sub_ids(tx, "alpha", at)?.is_empty());
        Ok(())
    })?;
    maintain_with_clock(&app, || at - 1)?;
    assert!(app.read(|tx| last_attempt(tx, "alpha"))?.is_none());
    maintain_with_clock(&app, || at + SCAN_MS)?;
    let first = latest(&app)?;
    assert_eq!(first["reason"], "no_subscription");
    assert_eq!(first["state"], "not_sent");
    maintain_with_clock(&app, || at + SCAN_MS * 3)?;
    assert_eq!(latest(&app)?, first);
    app.write(|tx| tx.del("event_route:alpha:task.available:expired"))?;
    maintain_with_clock(&app, || at + 86_400_000)?;
    assert_eq!(latest(&app)?, first);
    Ok(())
}

#[test]
fn a_live_route_manual_unsubscribe_disabled_cap_and_cooldown_each_protect_the_slot() -> Result<()> {
    let (_dir, app, at) = fixture()?;
    app.write(|tx| route(tx, "fresh", "alpha_q", at + 1))?;
    assert!(claim(&app, "no_subscription", at)?.is_none());
    app.write(|tx| {
        tx.del("event_route:alpha:task.available:fresh")?;
        tx.put(
            "dot_route_end:alpha",
            &json!({"queue":"alpha_q","at":at,"gone":false}),
        )
    })?;
    assert!(claim(&app, "no_subscription", at + SUBSCRIPTION_GRACE_MS)?.is_none());
    app.write(|tx| {
        tx.put(
            "dot_route_end:alpha",
            &json!({"queue":"alpha_q","at":at,"gone":true}),
        )
    })?;
    let account = app.read(|tx| tx.require("acct:alpha"))?;
    for (name, value) in [
        ("enabled", json!(false)),
        ("hard_cap", json!(0)),
        ("hard_brake", json!(true)),
        ("cooldown_until", json!(at + 4 * SUBSCRIPTION_GRACE_MS)),
        ("scopes", json!(["read"])),
        ("provider", json!("gemini_web")),
        ("queue", json!("other_q_2")),
    ] {
        let mut disabled = account.clone();
        disabled[name] = value;
        app.write(|tx| tx.put("acct:alpha", &disabled))?;
        assert!(
            claim(&app, "no_subscription", at + SUBSCRIPTION_GRACE_MS)?.is_none(),
            "{name}"
        );
    }
    app.write(|tx| tx.put("acct:alpha", &account))?;
    assert!(claim(&app, "no_subscription", at + SUBSCRIPTION_GRACE_MS - 1)?.is_none());
    assert!(claim(&app, "no_subscription", at + SUBSCRIPTION_GRACE_MS)?.is_some());
    Ok(())
}

#[test]
fn restore_between_reservation_and_dispatch_prevents_send() -> Result<()> {
    let (_root, app, at) = fixture()?;
    let cmd = claim(&app, "no_subscription", at)?.unwrap();
    app.write(|tx| route(tx, "fresh", "alpha_q", at + 60_000))?;
    run(&app, &cmd, |_| panic!("already subscribed"));
    assert_eq!(latest(&app)?["state"], "not_sent");
    Ok(())
}

#[test]
fn only_definite_failure_can_shorten_an_attempt_and_restart_keeps_the_deadline() -> Result<()> {
    for (state, seconds) in [
        (SendState::NotSent, 1800),
        (SendState::Sent, 14400),
        (SendState::Uncertain, 43200),
    ] {
        let (dir, app, at) = fixture()?;
        let first = claim(&app, "no_subscription", at)?.unwrap();
        assert!(app.write(|tx| begin(tx, &first, at))?);
        assert!(!app.write(|tx| begin(tx, &first, at))?);
        assert!(finish(&app, &first, state, at + 250)?);
        assert!(!finish(&app, &first, SendState::NotSent, at + 251)?);
        let config = (*app.config).clone();
        drop(app);
        let reopened = App::open(dir.path(), config)?;
        let end = at + 250 + seconds * 1000;
        let report = reopened.dot_diag.report(&reopened, 24, 10)?;
        let wake = &report["slots"][0]["wake"];
        assert_eq!(wake["state"], state.label());
        assert_eq!(wake["cooldown_until"], end);
        assert!(claim(&reopened, "second", end - 1)?.is_none());
        let next = claim(&reopened, "second", end)?.unwrap();
        assert_ne!(next.attempt_id, first.attempt_id);
        assert!(!finish(&reopened, &first, SendState::NotSent, end + 1)?);
        assert_eq!(latest(&reopened)?["attempt_id"], next.attempt_id);
        assert_eq!(latest(&reopened)?["state"], "reserved");
    }
    Ok(())
}

#[test]
fn simultaneous_causes_only_launch_once_and_unconfirmed_reservations_survive_a_crash() -> Result<()>
{
    let (root, app, at) = fixture()?;
    let barrier = Arc::new(Barrier::new(2));
    let mut handles = Vec::new();
    for reason in ["no_subscription", "expired_unclaimed"] {
        let waiter = barrier.clone();
        let app = app.clone();
        handles.push(std::thread::spawn(move || {
            waiter.wait();
            claim(&app, reason, at)
        }));
    }
    let mut commands = Vec::new();
    for handle in handles {
        if let Some(cmd) = handle.join().unwrap()? {
            commands.push(cmd);
        }
    }
    assert_eq!(commands.len(), 1);
    let first = commands.pop().unwrap();
    assert!(app.write(|tx| begin(tx, &first, at))?);
    let config = (*app.config).clone();
    drop(app);
    let reopened = App::open(root.path(), config)?;
    assert!(claim(&reopened, "no_subscription", at + 43_199_999)?.is_none());
    assert_eq!(
        reopened.read(|tx| status(tx, &reopened.config, "alpha", at + SCAN_MS + 1))?["state"],
        "uncertain"
    );
    let second = claim(&reopened, "no_subscription", at + 43_200_000)?.unwrap();
    assert!(!finish(
        &reopened,
        &first,
        SendState::NotSent,
        at + 43_200_001
    )?);
    assert_eq!(latest(&reopened)?["attempt_id"], second.attempt_id);
    Ok(())
}

#[test]
fn invalid_config_never_reserves_and_legacy_cooldown_is_not_reinterpreted_as_sent() -> Result<()> {
    let (_root, app, at) = fixture()?;
    app.write(|tx| {
        for config in [
            json!({"enabled":false,"slots":["alpha"],"command":"unused"}),
            json!({"enabled":true,"slots":["beta"],"command":"unused"}),
            json!({"enabled":true,"slots":["alpha"],"command":" "}),
        ] {
            assert!(claim_if_due(tx, &json!({"dot_wake":config}), "alpha", "test", at)?.is_none());
            assert!(last_attempt(tx, "alpha")?.is_none());
        }
        tx.put(&wake_key("alpha"), &json!(at))
    })?;
    assert!(claim(&app, "no_subscription", at - 60_000)?.is_none());
    assert!(claim(&app, "no_subscription", at + 43_199_999)?.is_none());
    assert!(claim(&app, "no_subscription", at + 43_200_000)?.is_some());
    assert_eq!(
        cooldown_ms(&json!({"cooldown_sec":7200}), "sent"),
        7_200_000
    );
    assert_eq!(
        cooldown_ms(&json!({"cooldown_sec":7200}), "uncertain"),
        43_200_000
    );
    assert_eq!(
        cooldown_ms(&json!({"cooldown_sec":43200}), "sent"),
        43_200_000
    );
    Ok(())
}
