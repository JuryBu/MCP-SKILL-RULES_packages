use super::*;

fn sample(at: u64) -> Value {
    json!({
        "plan_tier": "ultra", "observed_at": at,
        "current_used_pct": 0, "current_reset_at_ms": at + 10_000,
        "weekly_used_pct": 100, "weekly_reset_at_ms": at + 900_000
    })
}

fn observe(app: &App, actor: &Credentials, seq: u64, value: Value) -> Result<()> {
    let input = json!({
        "session_gen": 1, "heartbeat_seq": seq, "avail_ram_mb": 4096,
        "mem_load_pct": 50, "admit_new_dispatch": true,
        "counters": {"browser_active_pages": 0}, "active_leases": [],
        "slots": [{"slot_id": SLOT, "state": "ready", "quota_observation": value}]
    });
    let response = app.write(|tx| {
        presence::heartbeat(
            tx,
            actor,
            serde_json::from_value(input)?,
            &policy(),
            START + seq,
        )
    })?;
    assert_eq!(response["ok"], true);
    Ok(())
}

fn fixture(app: &App) -> Result<Credentials> {
    let actor = app.write(|tx| {
        spawn_task(tx, FIRST, START)?;
        pair(tx, "primary", "training")
    })?;
    register(app, &actor, "training", "boot", START)?;
    Ok(actor)
}

fn check_views(app: &App, expected: &Value) -> Result<()> {
    let state = crate::local::pool_status(app)?;
    assert_eq!(&state["slots"][0]["quota_observation"], expected);
    assert_eq!(
        state["usage"]["dot"]["provider_quota_observation"],
        "unknown"
    );
    for live in [true, false] {
        let panel = crate::local::dashboard::snapshot(app, "all", 0, "all", live)?;
        assert_eq!(&panel["accounts"][0]["quota_observation"], expected);
        assert!(!panel.to_string().contains(SLOT));
    }
    Ok(())
}

#[test]
fn idle_quota_survives_restart_and_never_merges_different_samples() -> Result<()> {
    let (directory, app) = crate::test_app()?;
    let actor = fixture(&app)?;
    check_views(&app, &Value::Null)?;
    let first = sample(START);
    observe(&app, &actor, 1, first.clone())?;
    observe(&app, &actor, 1, sample(START + 900))?;
    observe(&app, &actor, 2, sample(START - 1))?;
    observe(
        &app,
        &actor,
        3,
        json!({"observed_at":START,"plan_tier":"free"}),
    )?;
    beat(&app, &actor, 1, 4, START + 4, 0, json!([]))?;
    observe(&app, &actor, 5, Value::Null)?;
    check_views(&app, &first)?;
    drop(app);
    let app = App::open(directory.path(), json!({}))?;
    check_views(&app, &first)?;
    let partial = json!({"plan_tier":"pro", "observed_at":START+10, "weekly_used_pct":1});
    observe(&app, &actor, 6, sample(4_102_444_800_000))?;
    check_views(&app, &first)?;
    observe(&app, &actor, 7, partial.clone())?;
    check_views(&app, &partial)?;
    Ok(())
}

#[test]
fn invalid_quota_is_ignored_without_losing_the_heartbeat() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let actor = fixture(&app)?;
    observe(&app, &actor, 1, sample(START))?;
    let mut seq = 1;
    for (key, value) in [
        ("plan_tier", json!("unexpected-tier")),
        ("plan_tier", json!({"ultra":null})),
        ("extra", json!("reject-this-field")),
        ("observed_at", json!(0)),
        ("observed_at", json!(u64::MAX)),
        ("observed_at", Value::Null),
        ("current_used_pct", json!(1.5)),
        ("weekly_used_pct", json!(-1)),
        ("current_used_pct", json!(101)),
        ("weekly_used_pct", json!("99")),
        ("current_reset_at_ms", json!(0)),
        ("weekly_reset_at_ms", json!(true)),
    ] {
        seq += 1;
        let mut invalid = sample(START + seq);
        invalid[key] = value;
        observe(&app, &actor, seq, invalid)?;
    }
    for invalid in [json!("private"), json!({}), json!(["free", START + 99])] {
        seq += 1;
        observe(&app, &actor, seq, invalid)?;
    }
    let state = app.read(|tx| tx.require("runner:primary"))?;
    assert_eq!(state["heartbeat_seq"], seq);
    assert!(state["slots"][0].get("quota_observation").is_none());
    check_views(&app, &sample(START))?;
    Ok(())
}
