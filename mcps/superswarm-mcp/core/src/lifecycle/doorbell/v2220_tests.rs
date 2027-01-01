use super::{avoid_until, mark_alive, mark_suspect_with_subs, recommended, reprobe_failures};
use crate::events::budget::{Decision, Priority, check_and_reserve, snapshot};
use crate::lifecycle::{call_with_clock, maintain_with_clock};
use crate::{App, local, now, test_app};
use anyhow::Result;
use serde_json::{Value, json};
use std::sync::Arc;

fn seed_dot(app: &App, slot: &str, live: bool, cap: u64, priority: i64) -> Result<()> {
    app.write(|tx| {
        let queue = format!("{slot}_q");
        tx.put(
            &format!("acct:{slot}"),
            &json!({
                "principal_id":slot,"provider":"dot","enabled":true,"queue":queue,
                "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                "soft_cap":cap,"hard_cap":cap,"priority":priority
            }),
        )?;
        if live {
            let sub = format!("sub_{slot}");
            tx.put(
                &format!("event_route:{slot}:task.available:{sub}"),
                &Value::Null,
            )?;
            tx.put(
                &format!("subscription:{sub}"),
                &json!({
                    "id":sub,"principal_id":slot,"provider":"dot","queue":queue,
                    "tenant":"default","kind":"task.available","active":true,
                    "url":"https://callback.example.com/events","sealed_key":"fixture",
                    "generation":"first","expires_at":now()+86_400_000,"verified_at":now()
                }),
            )?;
        }
        Ok(())
    })
}

fn seed_task(app: &App, id: &str, slot: &str, start: u64) -> Result<()> {
    app.write(|tx| {
        tx.save_task(&json!({
            "id":id,"task_id":id,"name":id,"slot_id":slot,"queue":format!("{slot}_q"),
            "provider":"dot","internal_phase":"queued","status":"queued",
            "model":"gpt-6.2-astra","subagent_count":1,"message_seq":0,"lease_generation":0,
            "revision":1,"created_at":start,"manifest":[],"inbox_manifest":[]
        }))
    })
}

fn tick(app: &App, at: u64) -> Result<()> {
    maintain_with_clock(app, || at)?;
    crate::events::deliver_due_for_test(app, at, 200)?;
    Ok(())
}

fn claim(app: &App, slot: &str, id: &str, at: u64) -> Result<Value> {
    call_with_clock(
        app,
        &json!({"principal_id":slot}),
        "claim_task",
        &json!({"task_id":id}),
        0,
        || at,
    )
}

#[test]
fn v2220_queue_coalescing_progress_followup_and_critical_bypass() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    seed_dot(&app, "alpha", true, 6, 0)?;

    // Burst of 5 queued tasks produces ONLY 1 outbox bell and 4 coalesced records
    for i in 1..=5 {
        seed_task(&app, &format!("b{i}"), "alpha", start)?;
    }
    let outbox_before = app.read(|tx| tx.scan("event_outbox:"))?;
    assert_eq!(outbox_before.len(), 1);
    let diag = app.dot_diag.report(&app, 24, 50)?;
    assert_eq!(diag["summary"]["bells_coalesced"], 4);

    // Deliver the single bell -> dot_bell_sent_at recorded on representative task
    assert_eq!(crate::events::deliver_due_for_test(&app, start + 1_000, 200)?, 1);

    // Burst task b6 arrives inside 15s debounce window -> coalesced, needs_followup=true
    seed_task(&app, "b6", "alpha", start + 5_000)?;
    assert_eq!(app.read(|tx| tx.scan("event_outbox:"))?.len(), 1);

    // Without progress or poll, followup MUST NOT spam after 15s debounce
    maintain_with_clock(&app, || start + 25_000)?;
    assert_eq!(app.read(|tx| tx.scan("event_outbox:"))?.len(), 1);

    // Once Dot claims b1 (real progress!), followup pumps ONE fresh bell for remaining queued tasks
    let g1 = claim(&app, "alpha", "b1", start + 30_000)?;
    maintain_with_clock(&app, || start + 31_000)?;
    assert_eq!(app.read(|tx| tx.scan("event_outbox:"))?.len(), 2);

    // Running task lease-expiry reminder is NEVER coalesced away by queued bell state
    app.write(|tx| {
        let mut t = tx.require("task:b1")?;
        t["lease_expires_at"] = json!(start + 80_000);
        tx.save_task(&t)
    })?;
    maintain_with_clock(&app, || start + 35_000)?;
    let outbox_after_rem = app.read(|tx| tx.scan("event_outbox:"))?;
    assert_eq!(outbox_after_rem.len(), 3);
    assert!(g1["lease_token"].is_string());
    Ok(())
}

#[test]
fn v2220_hourly_budget_reserves_critical_and_budget_deferral_never_penalizes_source() -> Result<()> {
    let (_dir, mut app) = test_app()?;
    let start = now();
    Arc::make_mut(&mut app.config)["dot_event_hourly_budget"] = json!(4);
    Arc::make_mut(&mut app.config)["dot_event_daily_budget"] = json!(20);
    seed_dot(&app, "alpha", true, 4, 0)?;
    seed_dot(&app, "beta", true, 4, 1)?;

    // With hourly=4 and RESERVED_CRITICAL=2: Queued gets 2 seats, Critical gets 2 extra reserved seats
    app.write(|tx| {
        assert_eq!(
            check_and_reserve(tx, &app.config, "alpha", Priority::Queued, start)?,
            Decision::Allowed
        );
        assert_eq!(
            check_and_reserve(tx, &app.config, "alpha", Priority::Queued, start + 1_000)?,
            Decision::Allowed
        );
        assert!(matches!(
            check_and_reserve(tx, &app.config, "alpha", Priority::Queued, start + 2_000)?,
            Decision::DeferredUntil(_)
        ));
        // Critical still gets 2 reserved seats even when Queued is full!
        assert_eq!(
            check_and_reserve(tx, &app.config, "alpha", Priority::Critical, start + 2_000)?,
            Decision::Allowed
        );
        assert_eq!(
            check_and_reserve(tx, &app.config, "alpha", Priority::Critical, start + 3_000)?,
            Decision::Allowed
        );
        assert!(matches!(
            check_and_reserve(tx, &app.config, "alpha", Priority::Critical, start + 4_000)?,
            Decision::DeferredUntil(_)
        ));
        let snap = snapshot(tx, &app.config, "alpha", start + 4_000)?;
        assert_eq!(snap["hourly_used"], 4);
        assert_eq!(snap["hourly_cap"], 4);
        Ok(())
    })?;

    // Now enqueue a task on alpha when alpha's Queued budget is exhausted -> deliver defers it
    seed_task(&app, "budget_job", "alpha", start + 5_000)?;
    assert_eq!(crate::events::deliver_due_for_test(&app, start + 6_000, 200)?, 0);
    // At +270s (within reroute_delay + grace), task stays on alpha while waiting for local budget
    maintain_with_clock(&app, || start + 5_000 + 270_000)?;
    assert_eq!(app.read(|tx| tx.require("task:budget_job"))?["slot_id"], "alpha");
    // At +300s (reroute_delay + 30s grace), task reroutes to beta WITHOUT penalizing alpha!
    maintain_with_clock(&app, || start + 5_000 + 300_000)?;
    assert_eq!(app.read(|tx| tx.require("task:budget_job"))?["slot_id"], "beta");
    assert!(!recommended(&app.read(|tx| tx.require("acct:alpha"))?, start + 305_000));
    let diag = app.dot_diag.report(&app, 24, 50)?;
    assert!(diag["summary"]["bells_budget_deferred"].as_u64().unwrap_or(0) >= 1);
    Ok(())
}

#[test]
fn v2220_mark_suspect_without_claim_reminders_never_misses_previously_live_slot() -> Result<()> {
    let (_dir, app) = test_app()?;
    let t0 = now();
    seed_dot(&app, "alpha", true, 2, 0)?;
    // Slot was alive in the past (t0)
    app.write(|tx| {
        let mut a = tx.require("acct:alpha")?;
        mark_alive(&mut a, t0);
        tx.put("acct:alpha", &a)
    })?;
    // Later task arrives at t0 + 60s, bell delivered at t0 + 62s, zero claim_reminders!
    let t_bell = t0 + 62_000;
    let task_fresh = json!({
        "id": "t_new",
        "created_at": t0 + 60_000,
        "dot_bell_sent_at": t_bell
    });
    let mut acct = app.read(|tx| tx.require("acct:alpha"))?;
    // Old bug compared dot_last_live_at >= last_claim_reminder_at (0) and silently dropped suspicion!
    assert!(mark_suspect_with_subs(
        &mut acct,
        &task_fresh,
        t0 + 330_000,
        vec!["sub_alpha".into()]
    ));
    assert!(recommended(&acct, t0 + 330_000));

    // Conversely, if slot genuinely claimed something AFTER t_bell, late batch MUST NOT re-flag
    mark_alive(&mut acct, t_bell + 5_000);
    assert!(!mark_suspect_with_subs(
        &mut acct,
        &task_fresh,
        t0 + 340_000,
        vec!["sub_alpha".into()]
    ));
    assert!(!recommended(&acct, t0 + 340_000));
    Ok(())
}

#[test]
fn v2220_six_tier_backoff_covers_13_5h_and_no_alt_records_once_without_double_bump() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    seed_dot(&app, "alpha", true, 1, 0)?;

    // Single slot with no alternative: 270s silent overdue marks suspicion ONCE, repeated ticks & 900s expiry do NOT double-bump
    seed_task(&app, "solo", "alpha", start)?;
    tick(&app, start + 1_000)?;
    tick(&app, start + 270_000)?;
    let a1 = app.read(|tx| tx.require("acct:alpha"))?;
    assert!(recommended(&a1, start + 270_000));
    assert_eq!(reprobe_failures(&a1), 0);
    assert_eq!(avoid_until(&a1), start + 270_000 + 15 * 60_000);

    tick(&app, start + 300_000)?;
    tick(&app, start + 900_000)?;
    let a_after_exp = app.read(|tx| tx.require("acct:alpha"))?;
    assert_eq!(reprobe_failures(&a_after_exp), 0);

    // Verify full 6-tier ladder: 15m -> 30m -> 60m -> 120m -> 240m -> 480m (sum = 945m = 15.75h > 13.5h!)
    let mut acct = json!({"provider": "dot"});
    let expected_mins = [15_u64, 30, 60, 120, 240, 480, 480];
    let mut cursor = start + 10_000_000;
    for (idx, mins) in expected_mins.into_iter().enumerate() {
        let task = json!({"created_at": cursor - 270_000, "dot_bell_sent_at": cursor - 269_000});
        assert!(mark_suspect_with_subs(&mut acct, &task, cursor, vec!["sub_a".into()]));
        assert_eq!(reprobe_failures(&acct), idx as u64);
        assert_eq!(avoid_until(&acct), cursor + mins * 60_000, "tier {idx}");
        assert!(super::reprobe_promote_ready(&acct, None, start, avoid_until(&acct)));
        assert!(!super::is_cloud_background_stalled(&acct, None, start, avoid_until(&acct) + 120 * 60_000));
        cursor = avoid_until(&acct) + 270_000;
    }
    Ok(())
}

#[tokio::test]
async fn v2220_no_live_subscription_blocks_dispatch_and_ttl_null_applies_jitter() -> Result<()> {
    let (_dir, mut app) = test_app()?;
    Arc::make_mut(&mut app.config)["dot_require_live_subscription"] = json!(true);
    seed_dot(&app, "dead_slot", false, 3, 0)?;

    // All dot slots lack live subscription -> NO_LIVE_SUBSCRIPTION
    let err = local::call(
        &app,
        "swarm_spawn",
        &json!({"provider":"dot","model":"gpt-6.2-astra","prompt":"test"}),
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(err.contains("NO_LIVE_SUBSCRIPTION"), "got: {err}");

    // Add a live slot -> spawn routes strictly to live_slot even though dead_slot has better priority
    seed_dot(&app, "live_slot", true, 3, 5)?;
    let spawned = local::call(
        &app,
        "swarm_spawn",
        &json!({"provider":"dot","model":"gpt-6.2-astra","prompt":"test"}),
    )
    .await?;
    let tid = spawned["task_id"].as_str().unwrap();
    assert_eq!(app.read(|tx| tx.require(&format!("task:{tid}")))?["slot_id"], "live_slot");

    // ttlMs: null is accepted (no longer invalid_params) and falls within [90%, 100%] of 24h cap
    let principal = app.read(|tx| tx.require("acct:dead_slot"))?;
    let secret = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [21_u8; 32]);
    let params = json!({
        "name": "task.available",
        "arguments": {"queue": "dead_slot_q"},
        "delivery": {"mode": "webhook", "url": "https://callback.example.com/events", "secret": format!("whsec_{secret}")},
        "ttlMs": Value::Null,
        "cursor": Value::Null
    });
    let reply = crate::events::subscribe_for_test(&app, &principal, &params).await?;
    let sub_id = reply["id"].as_str().unwrap();
    let sub = app.read(|tx| tx.require(&format!("subscription:{sub_id}")))?;
    let granted = sub["expires_at"].as_u64().unwrap() - sub["verified_at"].as_u64().unwrap();
    let min_ttl = 86_400_000_u64 * 90 / 100;
    assert!((min_ttl..=86_400_000).contains(&granted), "granted={granted}");
    Ok(())
}

#[test]
fn v2220_diagnostics_blackbox_persists_across_restart_and_wake_enforces_12h_cooldown() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let cfg = json!({
        "logical_ingress_urls": ["https://gateway.example.com"],
        "dot_wake": {
            "enabled": true,
            "slots": ["alpha"],
            "cooldown_sec": 43200,
            "command": "python",
            "args": ["wake.py", "--slot", "{slot}", "--reason", "{reason}"]
        }
    });
    let t0 = now();
    let app = App::open(dir.path(), cfg.clone())?;
    seed_dot(&app, "alpha", true, 2, 0)?;

    // Default disabled wake never triggers
    app.write(|tx| {
        assert!(super::wake::claim_if_due(tx, &json!({}), "alpha", "test", t0)?.is_none());
        // Unlisted slot never triggers
        assert!(super::wake::claim_if_due(tx, &app.config, "beta", "test", t0)?.is_none());
        // Whitelisted slot triggers once, then blocked for 12h, then allowed after 12h
        let cmd1 = super::wake::claim_if_due(tx, &app.config, "alpha", "silent_overdue", t0)?;
        assert!(cmd1.is_some());
        assert_eq!(cmd1.unwrap().args, vec!["wake.py", "--slot", "alpha", "--reason", "silent_overdue"]);
        assert!(super::wake::claim_if_due(tx, &app.config, "alpha", "silent_overdue", t0 + 43_199_000)?.is_none());
        Ok(())
    })?;

    // Record blackbox diagnostics and flush on maintain
    app.dot_diag.record("alpha", "bell_enqueued", Some("t1"), Some("evt1"), t0);
    app.dot_diag.record("alpha", "bell_sent_2xx", Some("t1"), Some("evt1"), t0 + 10);
    app.dot_diag.record("alpha", "bell_coalesced", Some("t2"), None, t0 + 100);
    app.dot_diag.record("alpha", "task_claimed", Some("t1"), None, t0 + 5_000);
    maintain_with_clock(&app, || t0 + 70_000)?;
    drop(app);

    // Reopen across restart -> blackbox stats & 12h wake cooldown MUST survive!
    let reopened = App::open(dir.path(), cfg)?;
    let report = reopened.dot_diag.report(&reopened, 24, 50)?;
    assert_eq!(report["ok"], true);
    assert_eq!(report["summary"]["bells_enqueued"], 1);
    assert_eq!(report["summary"]["bells_sent_2xx"], 1);
    assert_eq!(report["summary"]["bells_coalesced"], 1);
    assert_eq!(report["summary"]["claims_observed"], 1);
    assert_eq!(report["summary"]["coalesce_saved_pct"], 50.0);
    reopened.write(|tx| {
        assert!(super::wake::claim_if_due(tx, &reopened.config, "alpha", "retry", t0 + 3_600_000)?.is_none());
        assert!(super::wake::claim_if_due(tx, &reopened.config, "alpha", "retry", t0 + 43_200_000)?.is_some());
        Ok(())
    })?;
    Ok(())
}

#[tokio::test]
async fn v2220_worker_release_surfaces_sanitized_progress_summary_or_default() -> Result<()> {
    let (_dir, app) = test_app()?;
    let with_progress = json!({
        "id": "rel_with_prog",
        "slot_id": "alpha",
        "provider": "gemini_web",
        "queue": "gemini-1",
        "internal_phase": "failed",
        "status": "failed",
        "model": "neon",
        "mode": "task",
        "created_at": now(),
        "completed_at": now(),
        "revision": 3,
        "manifest": [],
        "inbox_manifest": [],
        "progress": {"summary": "File sync error:\u{200b} failed to write sandbox"},
        "error": {"code": "TASK_FAILED", "stage": "worker_release"}
    });
    let no_progress = json!({
        "id": "rel_no_prog",
        "slot_id": "alpha",
        "provider": "gemini_web",
        "queue": "gemini-1",
        "internal_phase": "failed",
        "status": "failed",
        "model": "neon",
        "mode": "task",
        "created_at": now(),
        "completed_at": now(),
        "revision": 2,
        "manifest": [],
        "inbox_manifest": [],
        "error": {"code": "TASK_FAILED", "stage": "worker_release"}
    });
    app.write(|tx| {
        tx.save_task(&with_progress)?;
        tx.save_task(&no_progress)
    })?;
    let collected = local::call(
        &app,
        "swarm_collect",
        &json!({"task_ids": ["rel_with_prog", "rel_no_prog"], "view": "summary"}),
    )
    .await?;
    let msg1 = collected["tasks"][0]["error"]["message"].as_str().unwrap();
    assert!(msg1.contains("File sync error: failed to write sandbox"), "msg1={msg1}");
    assert!(!msg1.contains('\u{200b}'));
    let msg2 = collected["tasks"][1]["error"]["message"].as_str().unwrap();
    assert_eq!(msg2, "执行方已退单，原因不详。未提交文件。");
    Ok(())
}

#[test]
fn v2220_followup_skips_notified_rep_and_ignores_other_slot_claim() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    seed_dot(&app, "alpha", true, 4, 0)?;
    seed_dot(&app, "beta", true, 4, 1)?;

    // P0-1 regression: t1 delivered 2xx -> t2 coalesced inside 15s -> alpha polls list_tasks while t1 stays queued
    // After 15s grace, pump_queue_followup MUST skip t1 (already has event_once) and notify t2!
    seed_task(&app, "t1", "alpha", start)?;
    assert_eq!(crate::events::deliver_due_for_test(&app, start + 1_000, 200)?, 1);
    seed_task(&app, "t2", "alpha", start + 5_000)?;
    assert_eq!(app.read(|tx| tx.scan("event_outbox:"))?.len(), 1);

    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "list_tasks",
        &json!({"queue":"alpha_q","status":"queued"}),
        0,
        || start + 10_000,
    )?;
    maintain_with_clock(&app, || start + 20_000)?;
    let rows = app.read(|tx| tx.scan("event_outbox:"))?;
    assert_eq!(rows.len(), 2, "t2 must receive a fresh followup bell even though t1 is still queued");
    assert!(
        rows.iter().any(|(_, v)| v["task_id"] == "t2"),
        "followup bell must target unnotified t2"
    );

    let (_dir2, app2) = test_app()?;
    let s2 = now();
    seed_dot(&app2, "alpha", true, 4, 0)?;
    seed_dot(&app2, "beta", true, 4, 1)?;
    seed_task(&app2, "r1", "alpha", s2)?;
    assert_eq!(crate::events::deliver_due_for_test(&app2, s2 + 1_000, 200)?, 1);
    seed_task(&app2, "r2", "alpha", s2 + 5_000)?;
    seed_task(&app2, "other", "beta", s2 + 7_000)?;
    call_with_clock(
        &app2,
        &json!({"principal_id":"beta"}),
        "claim_task",
        &json!({"task_id":"other"}),
        0,
        || s2 + 8_000,
    )?;
    maintain_with_clock(&app2, || s2 + 20_000)?;
    assert_eq!(
        app2.read(|tx| tx.scan("event_outbox:"))?
            .iter()
            .filter(|(_, event)| event["sub_id"] == "sub_alpha")
            .count(),
        1
    );
    app2.write(|tx| {
        let mut r1 = tx.require("task:r1")?;
        r1["slot_id"] = json!("beta");
        r1["queue"] = json!("beta_q");
        r1["internal_phase"] = json!("claimed_by_model");
        r1["status"] = json!("running");
        tx.save_task(&r1)
    })?;
    maintain_with_clock(&app2, || s2 + 25_000)?;
    let alpha_bells: Vec<_> = app2
        .read(|tx| tx.scan("event_outbox:"))?
        .into_iter()
        .filter(|(_, v)| v["sub_id"] == "sub_alpha")
        .collect();
    assert_eq!(alpha_bells.len(), 2);
    assert_eq!(
        alpha_bells
            .iter()
            .filter(|(_, event)| event["task_id"] == "r2")
            .count(),
        1
    );
    maintain_with_clock(&app2, || s2 + 90_000)?;
    assert_eq!(
        app2.read(|tx| tx.scan("event_outbox:"))?
            .iter()
            .filter(|(_, event)| event["sub_id"] == "sub_alpha")
            .count(),
        2
    );
    Ok(())
}

#[tokio::test]
async fn v2220_budget_protected_expiry_no_penalty_and_reprobe_immediate_clears_on_fail() -> Result<()> {
    let (_dir, mut app) = test_app()?;
    let start = now();
    Arc::make_mut(&mut app.config)["dot_event_hourly_budget"] = json!(2);
    Arc::make_mut(&mut app.config)["dot_event_daily_budget"] = json!(10);
    Arc::make_mut(&mut app.config)["dot_require_live_subscription"] = json!(true);
    seed_dot(&app, "alpha", true, 2, 0)?;
    seed_dot(&app, "dead", false, 2, 0)?;

    // P1-4: dead slot reports soft_free=0, hard_free=0 in pool_status when live subscription is required
    let status = local::call(&app, "pool_status", &json!({"include_slots": true})).await?;
    let dead_slot = status["slots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["principal_id"] == "dead")
        .unwrap();
    assert_eq!(dead_slot["soft_free"], 0);
    assert_eq!(dead_slot["hard_free"], 0);

    // Exhaust alpha's hourly budget (2/2) so queued task is local_budget_deferred until 900s expiry (no alt slot)
    app.write(|tx| {
        assert_eq!(check_and_reserve(tx, &app.config, "alpha", Priority::Queued, start)?, Decision::Allowed);
        assert_eq!(check_and_reserve(tx, &app.config, "alpha", Priority::Queued, start + 1_000)?, Decision::Allowed);
        Ok(())
    })?;
    seed_task(&app, "starved", "alpha", start + 2_000)?;
    assert_eq!(crate::events::deliver_due_for_test(&app, start + 3_000, 200)?, 0);
    maintain_with_clock(&app, || start + 2_000 + 900_000)?;
    let a = app.read(|tx| tx.require("acct:alpha"))?;
    assert!(!recommended(&a, start + 902_000), "budget-deferred expiry must NOT flag alpha suspect");
    assert_eq!(a["consecutive_unclaimed"].as_u64().unwrap_or(0), 0);

    // Verify promote_reprobe_now clears dot_reprobe_immediate and advances backoff to 30m if reprobe fails again
    let mut acct = json!({"provider": "dot"});
    let t_fail1 = start + 1_000_000;
    assert!(mark_suspect_with_subs(&mut acct, &json!({"dot_bell_sent_at": t_fail1 - 60_000}), t_fail1, vec!["s1".into()]));
    super::promote_reprobe_now(&mut acct, t_fail1 + 10_000);
    assert_eq!(acct["dot_reprobe_immediate"], true);
    let t_fail2 = t_fail1 + 300_000;
    assert!(mark_suspect_with_subs(&mut acct, &json!({"dot_bell_sent_at": t_fail2 - 60_000}), t_fail2, vec!["s2".into()]));
    assert!(acct.get("dot_reprobe_immediate").is_none(), "second failure must clear dot_reprobe_immediate");
    assert_eq!(reprobe_failures(&acct), 1);
    assert_eq!(avoid_until(&acct), t_fail2 + 30 * 60_000);
    Ok(())
}

