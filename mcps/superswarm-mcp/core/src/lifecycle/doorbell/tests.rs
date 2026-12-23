use super::{annotate, avoid_until, mark_alive, recommended};
use crate::lifecycle::{call_with_clock, claim_deadline, maintain_with_clock};
use crate::{App, local, now, test_app};
use anyhow::Result;
use serde_json::{Value, json};
use std::sync::{Arc, Barrier};

fn account(app: &App, slot: &str, live: bool) -> Result<()> {
    app.write(|tx| {
        let queue = format!("{slot}_q");
        tx.put(
            &format!("acct:{slot}"),
            &json!({
                "principal_id":slot,"provider":"dot","enabled":true,"queue":queue,
                "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                "soft_cap":1,"hard_cap":1,"priority":if slot=="alpha"{-1}else{0}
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

fn enqueue(app: &App, id: &str, slot: &str, start: u64) -> Result<()> {
    app.write(|tx| {
        tx.save_task(&json!({
            "id":id,"task_id":id,"name":id,"slot_id":slot,"queue":format!("{slot}_q"),
            "provider":"dot","internal_phase":"queued","status":"queued",
            "model":"gpt-6.2-astra","subagent_count":1,"message_seq":0,"lease_generation":0,
            "revision":1,"created_at":start,"manifest":[],"inbox_manifest":[]
        }))
    })
}

fn read(app: &App, key: &str) -> Result<Value> {
    app.read(|tx| tx.require(key))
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

fn list(app: &App, slot: &str) -> Result<Value> {
    call_with_clock(
        app,
        &json!({"principal_id":slot}),
        "list_tasks",
        &json!({"queue":format!("{slot}_q"),"status":"queued"}),
        0,
        now,
    )
}

#[tokio::test]
async fn reroute_is_atomic_and_preserves_deadline_and_notification() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    account(&app, "alpha", true)?;
    account(&app, "beta", true)?;
    enqueue(&app, "job", "alpha", start)?;
    tick(&app, start + 90_000)?;
    tick(&app, start + 240_000)?;
    tick(&app, start + 269_999)?;
    let before = read(&app, "task:job")?;
    assert_eq!(before["slot_id"], "alpha");
    assert_eq!(before["claim_reminders"], 2);
    let healthy = list(&app, "alpha")?;
    assert_eq!(healthy["subscription_health"]["live"], true);
    assert_eq!(healthy["subscription_health"]["active_count"], 1);
    assert!(healthy["subscription_health"]["expires_at"].is_u64());
    assert!(healthy["subscription_health"]["remaining_sec"].is_u64());
    assert!(healthy["subscription_health"].get("resubscribe_recommended").is_none());
    tick(&app, start + 270_000)?;
    let moved = read(&app, "task:job")?;
    assert_eq!(moved["slot_id"], "beta");
    assert_eq!(moved["claim_reminders"], 0);
    assert_eq!(moved["dot_previous_slots"], json!(["alpha"]));
    assert_eq!(claim_deadline(&app, &moved), Some(start + 900_000));
    let alpha = list(&app, "alpha")?;
    assert_eq!(alpha["tasks"], json!([]));
    assert_eq!(alpha["subscription_health"]["live"], true);
    assert!(alpha["subscription_health"]["expires_at"].is_u64());
    assert_eq!(
        alpha["subscription_health"]["resubscribe_recommended"],
        true
    );
    assert_eq!(list(&app, "beta")?["tasks"][0]["task_id"], "job");
    app.read(|tx| {
        assert_eq!(tx.scan("event_once:sub_beta:first:job:")?.len(), 1);
        assert!(tx.scan("queue:alpha:")?.is_empty());
        assert_eq!(tx.scan("queue:beta:")?.len(), 1);
        Ok(())
    })?;
    for (tool, args, key) in [
        ("pool_status", json!({"include_slots":true}), "slots"),
        ("pool_manage", json!({"action":"list_accounts"}), "accounts"),
    ] {
        let view = local::call(&app, tool, &args).await?;
        let first = &view[key][0];
        assert_eq!(first["principal_id"], "alpha");
        assert_eq!(first["subscription"]["suspected"], true);
        assert_eq!(first["subscription"]["resubscribe_recommended"], true);
        assert_eq!(first["hard_free"], 0);
        assert_eq!(first["cooldown_until"], 0);
    }
    assert_eq!(
        claim(&app, "alpha", "job", start + 271_000)
            .unwrap_err()
            .to_string(),
        "TASK_NOT_FOUND"
    );
    claim(&app, "beta", "job", start + 271_001)?;
    assert_eq!(read(&app, "task:job")?["lease_generation"], 1);
    Ok(())
}

#[test]
fn late_second_bell_has_grace_and_each_hop_gets_fresh_bells_but_not_a_new_deadline() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    for slot in ["alpha", "beta"] {
        account(&app, slot, true)?;
    }
    enqueue(&app, "job", "alpha", start)?;
    tick(&app, start + 300_000)?;
    tick(&app, start + 329_999)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "alpha");
    tick(&app, start + 330_000)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "beta");
    app.write(|tx| {
        let mut recovered = tx.require("acct:alpha")?;
        mark_alive(&mut recovered, start + 340_000);
        tx.put("acct:alpha", &recovered)
    })?;
    account(&app, "gamma", true)?;
    for (elapsed, tier) in [(419_999, 0), (420_000, 1), (570_000, 2)] {
        tick(&app, start + elapsed)?;
        assert_eq!(read(&app, "task:job")?["claim_reminders"], tier);
    }
    tick(&app, start + 600_000)?;
    let moved = read(&app, "task:job")?;
    assert_eq!(moved["dot_previous_slots"], json!(["alpha", "beta"]));
    assert_eq!(moved["slot_id"], "gamma");
    assert_eq!(moved["reroute_count"], 2);
    assert_eq!(claim_deadline(&app, &moved), Some(start + 900_000));
    tick(&app, start + 900_000)?;
    assert_eq!(read(&app, "task:job")?["error"]["code"], "DOT_UNCLAIMED");
    Ok(())
}

#[test]
fn delayed_delivery_does_not_look_like_a_silent_worker() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    for slot in ["alpha", "beta"] {
        account(&app, slot, true)?;
    }
    enqueue(&app, "job", "alpha", start)?;
    tick(&app, start + 90_000)?;
    maintain_with_clock(&app, || start + 240_000)?;
    maintain_with_clock(&app, || start + 270_000)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "alpha");
    assert_eq!(
        crate::events::deliver_due_for_test(&app, start + 278_000, 200)?,
        1
    );
    tick(&app, start + 307_999)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "alpha");
    tick(&app, start + 308_000)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "beta");
    claim(&app, "beta", "job", start + 308_001)?;
    Ok(())
}

#[test]
fn concurrent_claim_or_move_not_both() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    for slot in ["alpha", "beta"] {
        account(&app, slot, true)?;
    }
    enqueue(&app, "job", "alpha", start)?;
    tick(&app, start + 240_000)?;
    let race = Barrier::new(2);
    let result = std::thread::scope(|threads| {
        let worker = threads.spawn(|| {
            race.wait();
            claim(&app, "alpha", "job", start + 270_000)
        });
        race.wait();
        tick(&app, start + 270_000).unwrap();
        worker.join().unwrap()
    });
    let current = read(&app, "task:job")?;
    if result.is_ok() {
        assert_eq!(current["slot_id"], "alpha");
        assert_eq!(current["internal_phase"], "claimed_by_model");
        assert!(!recommended(&read(&app, "acct:alpha")?, start + 270_001));
        assert!(app.read(|tx| tx.scan("event_once:sub_beta:"))?.is_empty());
    } else {
        assert_eq!(result.unwrap_err().to_string(), "TASK_NOT_FOUND");
        assert_eq!(current["slot_id"], "beta");
        claim(&app, "beta", "job", start + 270_001)?;
    }
    assert_eq!(read(&app, "task:job")?["lease_generation"], 1);
    Ok(())
}

#[test]
fn no_swap_no_dead_subscription_no_overbooking_and_opt_out() -> Result<()> {
    let (_dir, mut app) = test_app()?;
    let start = now();
    for slot in ["alpha", "beta"] {
        account(&app, slot, true)?;
        enqueue(&app, slot, slot, start)?;
    }
    account(&app, "offline", false)?;
    tick(&app, start + 240_000)?;
    tick(&app, start + 270_000)?;
    assert_eq!(read(&app, "task:alpha")?["slot_id"], "alpha");
    assert_eq!(read(&app, "task:beta")?["slot_id"], "beta");
    assert!(!recommended(&read(&app, "acct:alpha")?, start + 270_000));
    account(&app, "gamma", true)?;
    for delay in [0, 360] {
        Arc::make_mut(&mut app.config)["dot_reroute_after_sec"] = json!(delay);
        tick(&app, start + 359_999)?;
        assert!(app.read(|tx| tx.scan("queue:gamma:"))?.is_empty());
    }
    tick(&app, start + 360_000)?;
    assert_eq!(app.read(|tx| tx.scan("queue:gamma:"))?.len(), 1);
    assert!(app.read(|tx| tx.scan("queue:offline:"))?.is_empty());
    assert_eq!(app.read(|tx| tx.active_tasks())?.len(), 2);
    Ok(())
}

#[test]
fn reissuing_an_old_lease_is_not_proof_of_recovery() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    account(&app, "alpha", true)?;
    account(&app, "beta", true)?;
    enqueue(&app, "claimed", "alpha", start)?;
    claim(&app, "alpha", "claimed", start)?;
    enqueue(&app, "silent", "alpha", start)?;
    tick(&app, start + 240_000)?;
    tick(&app, start + 270_000)?;
    assert_eq!(read(&app, "task:silent")?["slot_id"], "beta");
    let replacement = claim(&app, "alpha", "claimed", start + 271_000)?;
    assert_eq!(replacement["recovered"], true);
    assert!(recommended(&read(&app, "acct:alpha")?, start + 271_000));
    Ok(())
}

#[test]
fn a_late_alternative_cannot_take_a_nearly_expired_task() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    account(&app, "alpha", true)?;
    enqueue(&app, "job", "alpha", start)?;
    tick(&app, start + 240_000)?;
    tick(&app, start + 270_000)?;
    account(&app, "beta", true)?;
    for elapsed in [780_000, 898_000, 900_000] {
        tick(&app, start + elapsed)?;
        assert_eq!(read(&app, "task:job")?["slot_id"], "alpha");
    }
    assert_eq!(read(&app, "task:job")?["internal_phase"], "expired");
    assert!(!recommended(&read(&app, "acct:beta")?, start + 900_000));
    Ok(())
}

#[tokio::test]
async fn recommended_slot_after_avoidance_is_single_unit_and_ranked_below_healthy() -> Result<()> {
    let (_dir, app) = test_app()?;
    let stamp = now();
    let suspect_at = stamp.saturating_sub(20 * 60_000);
    app.write(|tx| {
        tx.put(
            "acct:alpha",
            &json!({
                "principal_id":"alpha","provider":"dot","enabled":true,"queue":"alpha_q",
                "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                "soft_cap":3,"hard_cap":6,"weight":5,"priority":-1,
                "dot_suspect_at":suspect_at,"dot_suspect_sub_ids":["sub_old"]
            }),
        )?;
        tx.put(
            "acct:beta",
            &json!({
                "principal_id":"beta","provider":"dot","enabled":true,"queue":"beta_q",
                "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                "soft_cap":1,"hard_cap":2,"weight":1,"priority":0
            }),
        )
    })?;

    let status = local::call(&app, "pool_status", &json!({"include_slots":true})).await?;
    let alpha_view = status["slots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["principal_id"] == "alpha")
        .unwrap();
    assert_eq!(alpha_view["soft_cap"], 3);
    assert_eq!(alpha_view["hard_cap"], 6);
    assert_eq!(alpha_view["soft_free"], 1);
    assert_eq!(alpha_view["hard_free"], 1);

    let spawn = || {
        json!({
            "provider":"dot","model":"gpt-6.2-astra","prompt":"probe",
            "name":"probe-tier"
        })
    };
    let t1 = local::call(&app, "swarm_spawn", &spawn()).await?;
    let t2 = local::call(&app, "swarm_spawn", &spawn()).await?;
    assert_eq!(
        read(&app, &format!("task:{}", t1["task_id"].as_str().unwrap()))?["slot_id"],
        "beta"
    );
    assert_eq!(
        read(&app, &format!("task:{}", t2["task_id"].as_str().unwrap()))?["slot_id"],
        "beta"
    );
    let t3 = local::call(&app, "swarm_spawn", &spawn()).await?;
    let t3_id = t3["task_id"].as_str().unwrap().to_owned();
    assert_eq!(read(&app, &format!("task:{t3_id}"))?["slot_id"], "alpha");
    let t4_err = local::call(&app, "swarm_spawn", &spawn())
        .await
        .unwrap_err()
        .to_string();
    assert!(t4_err.contains("NO_FREE_SLOTS"), "unexpected err: {t4_err}");

    claim(&app, "alpha", &t3_id, now())?;
    let after = local::call(&app, "pool_status", &json!({"include_slots":true})).await?;
    let alpha_after = after["slots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["principal_id"] == "alpha")
        .unwrap();
    assert_eq!(alpha_after["soft_free"], 2);
    assert_eq!(alpha_after["hard_free"], 5);
    Ok(())
}

#[test]
fn ordinary_new_claim_clears_only_suspicion_and_late_batch_cannot_reflag() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    account(&app, "alpha", true)?;
    account(&app, "beta", true)?;
    enqueue(&app, "old", "alpha", start)?;
    enqueue(&app, "new", "alpha", start + 200_000)?;
    tick(&app, start + 240_000)?;
    tick(&app, start + 270_000)?;
    let suspect = read(&app, "acct:alpha")?;
    assert_eq!(avoid_until(&suspect), start + 1_170_000);
    let mut view = json!({});
    annotate(&mut view, &suspect, start + 1_170_000);
    assert_eq!(view["suspected"], false);
    assert_eq!(view["resubscribe_recommended"], true);
    assert!(!recommended(&suspect, start + 270_000 + 86_400_000));
    claim(&app, "alpha", "new", start + 271_000)?;
    let mut healthy = read(&app, "acct:alpha")?;
    assert!(!recommended(&healthy, start + 271_000));
    super::mark_suspect(
        &mut healthy,
        &json!({"last_claim_reminder_at":start+240_000}),
        start + 271_001,
    );
    assert!(!recommended(&healthy, start + 271_001));
    Ok(())
}
