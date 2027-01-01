use super::{annotate, avoid_until, mark_alive, recommended};
use crate::lifecycle::{call_with_clock, claim_deadline, maintain_with_clock};
use crate::{App, local, now, test_app};
use anyhow::Result;
use serde_json::{Value, json};
use std::sync::{Arc, Barrier};

mod trial;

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
    assert_eq!(before["claim_reminders"].as_u64().unwrap_or(0), 0);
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
    // Deliver initial bell late at +260s -> 30s grace window protects alpha until +290s
    assert_eq!(
        crate::events::deliver_due_for_test(&app, start + 260_000, 200)?,
        1
    );
    tick(&app, start + 289_999)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "alpha");
    tick(&app, start + 290_000)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "beta");
    app.write(|tx| {
        let mut recovered = tx.require("acct:alpha")?;
        mark_alive(&mut recovered, start + 340_000);
        tx.put("acct:alpha", &recovered)
    })?;
    account(&app, "gamma", true)?;
    tick(&app, start + 290_000 + 269_999)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "beta");
    assert_eq!(read(&app, "task:job")?["claim_reminders"].as_u64().unwrap_or(0), 0);
    tick(&app, start + 290_000 + 270_000)?;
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
    // If initial bell is undelivered past MAX_INFLIGHT_WAIT_MS and rerouted to save the task, alpha is NOT penalized!
    maintain_with_clock(&app, || start + 270_000)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "beta");
    assert!(!recommended(&read(&app, "acct:alpha")?, start + 270_000));
    // And on beta, once beta's bell is delivered at +278s, beta enjoys the full 30s grace window
    assert_eq!(
        crate::events::deliver_due_for_test(&app, start + 538_000, 200)?,
        1
    );
    tick(&app, start + 567_999)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "beta");
    claim(&app, "beta", "job", start + 568_000)?;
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
    // V2.2.20: even with no alternative slot, silent overdue records suspicion once idempotently
    assert!(recommended(&read(&app, "acct:alpha")?, start + 270_000));
    let recorded_at = read(&app, "acct:alpha")?["dot_suspect_at"].as_u64();
    tick(&app, start + 275_000)?;
    assert_eq!(read(&app, "acct:alpha")?["dot_suspect_at"].as_u64(), recorded_at);
    assert_eq!(super::reprobe_failures(&read(&app, "acct:alpha")?), 0);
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

    let claim_grant = claim(&app, "alpha", &t3_id, now())?;
    let pending_after_claim =
        local::call(&app, "pool_status", &json!({"include_slots":true})).await?;
    let alpha_pending = pending_after_claim["slots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["principal_id"] == "alpha")
        .unwrap();
    // Until first activity arrives, reprobe single-slot cap stays enforced (0 free while 1 held)
    assert_eq!(alpha_pending["soft_free"], 0);
    assert_eq!(alpha_pending["hard_free"], 0);

    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "report_progress",
        &json!({
            "task_id": t3_id,
            "lease_token": claim_grant["lease_token"],
            "percent": 10,
            "summary": "first report"
        }),
        0,
        now,
    )?;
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
    assert!(recommended(&suspect, start + 270_000 + 86_400_000));
    assert!(!recommended(&suspect, start + 270_000 + 172_800_000));
    claim(&app, "alpha", "new", start + 271_000)?;
    let mut healthy = read(&app, "acct:alpha")?;
    assert!(!recommended(&healthy, start + 271_000));
    super::mark_suspect(
        &mut healthy,
        &json!({"dot_bell_sent_at":start+240_000}),
        start + 271_001,
    );
    assert!(!recommended(&healthy, start + 271_001));
    Ok(())
}

#[tokio::test]
async fn first_report_timeout_reroutes_silent_claim_revokes_old_lease_and_flags_slot() -> Result<()>
{
    let (_dir, app) = test_app()?;
    let start = now();
    account(&app, "alpha", true)?;
    account(&app, "beta", true)?;
    enqueue(&app, "stalled_job", "alpha", start)?;
    let grant = claim(&app, "alpha", "stalled_job", start)?;
    let old_lease = grant["lease_token"].as_str().unwrap().to_owned();
    assert_eq!(read(&app, "task:stalled_job")?["lease_generation"], 1);

    tick(&app, start + 299_999)?;
    let before = read(&app, "task:stalled_job")?;
    assert_eq!(before["slot_id"], "alpha");
    assert_eq!(before["internal_phase"], "claimed_by_model");

    tick(&app, start + 300_000)?;
    let moved = read(&app, "task:stalled_job")?;
    assert_eq!(moved["slot_id"], "beta");
    assert_eq!(moved["queue"], "beta_q");
    assert_eq!(moved["internal_phase"], "queued");
    assert_eq!(moved["status"], "queued");
    assert_eq!(moved["lease_generation"], 1);
    assert!(moved["lease_hash"].is_null());
    assert!(moved["claimed_at"].is_null());
    assert!(moved["lease_expires_at"].is_null());
    assert!(moved["available_at"].is_null());
    assert_eq!(moved["dot_first_report_rerouted_at"], start + 300_000);
    assert_eq!(moved["reroute_count"], 1);
    assert_eq!(moved["dot_first_report_reroutes"], 1);
    assert_eq!(moved["dot_previous_slots"], json!(["alpha"]));
    assert_eq!(moved["claim_reminders"], 0);

    let alpha_acct = read(&app, "acct:alpha")?;
    assert!(recommended(&alpha_acct, start + 300_000));
    assert_eq!(avoid_until(&alpha_acct), start + 300_000 + 900_000);
    assert!(super::is_suspect_sub_id(&alpha_acct, "sub_alpha"));
    assert_eq!(read(&app, "stalled:dot:alpha")?["consecutive_stalled"], 1);

    for (tool, args) in [
        (
            "heartbeat_task",
            json!({"task_id":"stalled_job","lease_token":old_lease}),
        ),
        (
            "report_progress",
            json!({"task_id":"stalled_job","lease_token":old_lease,"summary":"late"}),
        ),
        (
            "complete_task",
            json!({"task_id":"stalled_job","lease_token":old_lease,"result":"late"}),
        ),
        (
            "release_task",
            json!({"task_id":"stalled_job","lease_token":old_lease,"error":{"code":"LATE"}}),
        ),
        (
            "workspace_list",
            json!({"task_id":"stalled_job","lease_token":old_lease,"root":"outbox"}),
        ),
        ("claim_task", json!({"task_id":"stalled_job"})),
    ] {
        let err = call_with_clock(
            &app,
            &json!({"principal_id":"alpha"}),
            tool,
            &args,
            0,
            || start + 300_500,
        )
        .unwrap_err()
        .to_string();
        assert_eq!(err, "TASK_NOT_FOUND", "tool={tool}");
    }
    let beta_old_lease_err = call_with_clock(
        &app,
        &json!({"principal_id":"beta"}),
        "heartbeat_task",
        &json!({"task_id":"stalled_job","lease_token":old_lease}),
        0,
        || start + 300_600,
    )
    .unwrap_err()
    .to_string();
    assert_eq!(beta_old_lease_err, "LEASE_INVALID");

    app.read(|tx| {
        assert_eq!(tx.scan("event_once:sub_beta:first:stalled_job:")?.len(), 1);
        assert!(tx.scan("queue:alpha:")?.is_empty());
        assert_eq!(tx.scan("queue:beta:")?.len(), 1);
        Ok(())
    })?;

    let new_grant = claim(&app, "beta", "stalled_job", start + 301_000)?;
    assert_eq!(new_grant["lease_generation"], 2);
    assert_ne!(new_grant["lease_token"].as_str().unwrap(), old_lease);
    let summary = local::call(
        &app,
        "swarm_collect",
        &json!({"task_ids":["stalled_job"],"view":"summary"}),
    )
    .await?;
    assert_eq!(summary["tasks"][0]["reroute_count"], 1);
    assert_eq!(summary["tasks"][0]["dot_first_report_reroutes"], 1);
    let claimed_beta = read(&app, "task:stalled_job")?;
    assert!(claimed_beta.get("dot_first_report_rerouted_gen").is_none());
    assert!(claimed_beta.get("dot_first_report_rerouted_at").is_none());
    let beta_stale_err = call_with_clock(
        &app,
        &json!({"principal_id":"beta"}),
        "heartbeat_task",
        &json!({"task_id":"stalled_job","lease_token":old_lease}),
        0,
        || start + 301_500,
    )
    .unwrap_err()
    .to_string();
    assert_eq!(beta_stale_err, "LEASE_INVALID");
    let done = call_with_clock(
        &app,
        &json!({"principal_id":"beta"}),
        "complete_task",
        &json!({"task_id":"stalled_job","lease_token":new_grant["lease_token"],"result":"ok"}),
        0,
        || start + 302_000,
    )?;
    assert_eq!(done["task"]["status"], "completed");
    Ok(())
}

#[test]
fn first_report_timeout_respects_activity_signals_including_workspace_list() -> Result<()> {
    let (_dir, app) = test_app()?;
    let ws = tempfile::tempdir()?;
    std::fs::write(ws.path().join("note.txt"), b"hello")?;
    let start = now();
    app.write(|tx| {
        for slot in ["alpha", "beta"] {
            let queue = format!("{slot}_q");
            tx.put(
                &format!("acct:{slot}"),
                &json!({
                    "principal_id":slot,"provider":"dot","enabled":true,"queue":queue,
                    "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                    "soft_cap":8,"hard_cap":8
                }),
            )?;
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
                    "generation":"first","expires_at":start+86_400_000,"verified_at":start
                }),
            )?;
        }
        for id in [
            "hb",
            "prog",
            "list_only",
            "read_zero",
            "write_part",
            "verified_only",
            "sample",
        ] {
            let mut task = json!({
                "id":id,"task_id":id,"name":id,"slot_id":"alpha","queue":"alpha_q",
                "provider":"dot","internal_phase":"queued","status":"queued",
                "model":"gpt-6.2-astra","subagent_count":1,"message_seq":0,"lease_generation":0,
                "revision":1,"created_at":start,"manifest":[],"inbox_manifest":[],
                "workspace":{"root_path":ws.path(),"access":"ro"}
            });
            if id == "sample" {
                task["purpose"] = json!("speed_sample");
                task["workspace"] = Value::Null;
            }
            tx.save_task(&task)?;
        }
        Ok(())
    })?;

    let mut tokens = std::collections::BTreeMap::new();
    for id in [
        "hb",
        "prog",
        "list_only",
        "read_zero",
        "write_part",
        "verified_only",
        "sample",
    ] {
        let g = claim(&app, "alpha", id, start)?;
        tokens.insert(id, g["lease_token"].as_str().unwrap().to_owned());
    }
    app.write(|tx| {
        let mut verified = tx.require("task:verified_only")?;
        verified["verified_runtime"] = json!({"model":"gpt-6.2-astra"});
        tx.save_task(&verified)
    })?;
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "heartbeat_task",
        &json!({"task_id":"hb","lease_token":tokens["hb"]}),
        0,
        || start + 10_000,
    )?;
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "report_progress",
        &json!({"task_id":"prog","lease_token":tokens["prog"],"summary":"working"}),
        0,
        || start + 10_000,
    )?;
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "workspace_list",
        &json!({"task_id":"list_only","lease_token":tokens["list_only"],"root":"workspace"}),
        0,
        || start + 10_000,
    )?;
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "workspace_read_chunk",
        &json!({"task_id":"read_zero","lease_token":tokens["read_zero"],"root":"workspace","rel_path":"note.txt","offset":5,"length":10}),
        0,
        || start + 10_000,
    )?;
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "workspace_write_chunk",
        &json!({
            "task_id":"write_part","lease_token":tokens["write_part"],
            "file_id":"f1","rel_path":"out.txt","offset":0,
            "chunk_sha256":crate::sha(b""),"data_base64":""
        }),
        0,
        || start + 10_000,
    )?;

    tick(&app, start + 360_000)?;
    for id in [
        "hb",
        "prog",
        "list_only",
        "read_zero",
        "write_part",
        "verified_only",
        "sample",
    ] {
        let row = read(&app, &format!("task:{id}"))?;
        assert_eq!(row["slot_id"], "alpha", "task {id} should not be rerouted");
        assert_eq!(row["internal_phase"], "claimed_by_model", "task {id}");
    }
    assert!(!recommended(&read(&app, "acct:alpha")?, start + 360_000));
    Ok(())
}

#[test]
fn first_report_two_stalls_two_seconds_apart_cool_and_flag_without_overwriting() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    app.write(|tx| {
        for slot in ["alpha", "beta"] {
            let queue = format!("{slot}_q");
            tx.put(
                &format!("acct:{slot}"),
                &json!({
                    "principal_id":slot,"provider":"dot","enabled":true,"queue":queue,
                    "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                    "soft_cap":4,"hard_cap":4
                }),
            )?;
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
                    "generation":"first","expires_at":start+86_400_000,"verified_at":start
                }),
            )?;
        }
        Ok(())
    })?;
    enqueue(&app, "job1", "alpha", start)?;
    enqueue(&app, "job2", "alpha", start)?;
    claim(&app, "alpha", "job1", start)?;
    claim(&app, "alpha", "job2", start + 2_000)?;

    tick(&app, start + 300_000)?;
    assert_eq!(read(&app, "task:job1")?["slot_id"], "beta");
    assert_eq!(read(&app, "task:job2")?["slot_id"], "alpha");
    assert_eq!(read(&app, "stalled:dot:alpha")?["consecutive_stalled"], 1);
    assert!(!recommended(&read(&app, "acct:alpha")?, start + 300_000));

    tick(&app, start + 302_000)?;
    assert_eq!(read(&app, "task:job2")?["slot_id"], "beta");
    let alpha = read(&app, "acct:alpha")?;
    assert_eq!(alpha["cooldown_reason"], "auto_stalled_cooldown");
    assert_eq!(alpha["cooldown_until"], start + 302_000 + 900_000);
    assert!(recommended(&alpha, start + 302_000));
    assert!(super::is_suspect_sub_id(&alpha, "sub_alpha"));
    Ok(())
}

#[test]
fn first_report_timeout_no_alt_opt_out_clamp_and_second_hop_cap() -> Result<()> {
    let (_dir, mut app) = test_app()?;
    let start = now();
    account(&app, "alpha", true)?;
    account(&app, "offline", false)?;
    enqueue(&app, "job", "alpha", start)?;
    claim(&app, "alpha", "job", start + 700_000)?;

    tick(&app, start + 1_000_000)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "alpha");
    assert_eq!(read(&app, "task:job")?["internal_phase"], "claimed_by_model");
    app.read(|tx| {
        let tasks = tx.active_tasks()?;
        assert!(!crate::local::reroute::can_redistribute(
            &app,
            tx,
            &tasks,
            start + 1_000_000
        )?);
        Ok(())
    })?;

    account(&app, "beta", true)?;
    Arc::make_mut(&mut app.config)["dot_first_report_timeout_sec"] = json!(0);
    tick(&app, start + 1_000_100)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "alpha");

    Arc::make_mut(&mut app.config)["dot_first_report_timeout_sec"] = json!(10);
    enqueue(&app, "short_clamp", "alpha", start + 1_000_200)?;
    app.write(|tx| {
        let mut a = tx.require("acct:alpha")?;
        a["soft_cap"] = json!(3);
        a["hard_cap"] = json!(3);
        tx.put("acct:alpha", &a)?;
        let mut b = tx.require("acct:beta")?;
        b["soft_cap"] = json!(3);
        b["hard_cap"] = json!(3);
        tx.put("acct:beta", &b)
    })?;
    claim(&app, "alpha", "short_clamp", start + 1_000_200)?;
    tick(&app, start + 1_060_199)?;
    assert_eq!(read(&app, "task:short_clamp")?["slot_id"], "alpha");
    tick(&app, start + 1_060_200)?;
    assert_eq!(read(&app, "task:short_clamp")?["slot_id"], "beta");

    let job = read(&app, "task:job")?;
    assert_eq!(job["slot_id"], "beta");
    assert_eq!(job["internal_phase"], "queued");
    assert_eq!(job["reroute_count"], 1);
    let hop1_at = job["dot_rerouted_at"].as_u64().unwrap();
    assert_eq!(job["dot_first_report_rerouted_at"], hop1_at);
    assert!(job["available_at"].is_null());
    let refreshed_deadline = claim_deadline(&app, &job).unwrap();
    assert_eq!(refreshed_deadline, hop1_at + 900_000);

    Arc::make_mut(&mut app.config)["dot_first_report_timeout_sec"] = json!(9999);
    assert_eq!(super::first_report_timeout_ms(&app), Some(3_600_000));
    Arc::make_mut(&mut app.config)["dot_first_report_timeout_sec"] = json!(10);

    account(&app, "gamma", true)?;
    tick(&app, hop1_at + 90_000)?;
    tick(&app, hop1_at + 240_000)?;
    tick(&app, hop1_at + 270_000)?;
    let hop2 = read(&app, "task:job")?;
    assert_eq!(hop2["slot_id"], "gamma");
    assert_eq!(hop2["reroute_count"], 2);
    assert_eq!(hop2["dot_previous_slots"], json!(["alpha", "beta"]));

    claim(&app, "gamma", "job", hop1_at + 271_000)?;
    account(&app, "delta", true)?;
    tick(&app, hop1_at + 400_000)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "gamma");
    assert_eq!(read(&app, "task:job")?["internal_phase"], "claimed_by_model");
    Ok(())
}

#[test]
fn first_report_timeout_respects_recovery_clock_and_heartbeat_race() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    account(&app, "alpha", true)?;
    account(&app, "beta", true)?;
    enqueue(&app, "job", "alpha", start)?;
    let first = claim(&app, "alpha", "job", start)?;
    let recovered = claim(&app, "alpha", "job", start + 200_000)?;
    assert_eq!(recovered["recovered"], true);
    assert_ne!(first["lease_token"], recovered["lease_token"]);

    tick(&app, start + 499_999)?;
    assert_eq!(read(&app, "task:job")?["slot_id"], "alpha");

    let lease = recovered["lease_token"].as_str().unwrap().to_owned();
    let race = Barrier::new(2);
    let hb_result = std::thread::scope(|threads| {
        let worker = threads.spawn(|| {
            race.wait();
            call_with_clock(
                &app,
                &json!({"principal_id":"alpha"}),
                "heartbeat_task",
                &json!({"task_id":"job","lease_token":lease}),
                0,
                || start + 500_000,
            )
        });
        race.wait();
        tick(&app, start + 500_000).unwrap();
        worker.join().unwrap()
    });
    let current = read(&app, "task:job")?;
    if hb_result.is_ok() {
        assert_eq!(current["slot_id"], "alpha");
        assert_eq!(current["internal_phase"], "claimed_by_model");
        assert_eq!(current["last_heartbeat_at"], start + 500_000);
    } else {
        assert_eq!(hb_result.unwrap_err().to_string(), "TASK_NOT_FOUND");
        assert_eq!(current["slot_id"], "beta");
        assert_eq!(current["internal_phase"], "queued");
    }
    Ok(())
}

#[test]
fn first_report_timeout_yields_to_lease_expiry_at_exact_boundary() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    account(&app, "alpha", true)?;
    account(&app, "beta", true)?;
    enqueue(&app, "short_lease", "alpha", start)?;
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "claim_task",
        &json!({"task_id":"short_lease","lease_seconds":300}),
        0,
        || start,
    )?;
    tick(&app, start + 300_000)?;
    let expired = read(&app, "task:short_lease")?;
    assert_eq!(expired["slot_id"], "alpha");
    assert_eq!(expired["internal_phase"], "expired");
    assert_eq!(expired["error"]["code"], "LEASE_EXPIRED");
    Ok(())
}

#[test]
fn first_report_timeout_never_reroutes_after_recovery_if_prior_generation_had_activity()
-> Result<()> {
    let (_dir, app) = test_app()?;
    let ws = tempfile::tempdir()?;
    std::fs::write(ws.path().join("doc.txt"), b"abcdef")?;
    let start = now();
    app.write(|tx| {
        for slot in ["alpha", "beta"] {
            let queue = format!("{slot}_q");
            tx.put(
                &format!("acct:{slot}"),
                &json!({
                    "principal_id":slot,"provider":"dot","enabled":true,"queue":queue,
                    "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                    "soft_cap":6,"hard_cap":6
                }),
            )?;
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
                    "generation":"first","expires_at":start+86_400_000,"verified_at":start
                }),
            )?;
        }
        for id in ["rec_prog", "rec_io", "rec_list"] {
            tx.save_task(&json!({
                "id":id,"task_id":id,"name":id,"slot_id":"alpha","queue":"alpha_q",
                "provider":"dot","internal_phase":"queued","status":"queued",
                "model":"gpt-6.2-astra","subagent_count":1,"message_seq":0,"lease_generation":0,
                "revision":1,"created_at":start,"manifest":[],"inbox_manifest":[],
                "workspace":{"root_path":ws.path(),"access":"ro"}
            }))?;
        }
        Ok(())
    })?;

    let g_prog = claim(&app, "alpha", "rec_prog", start)?;
    let g_io = claim(&app, "alpha", "rec_io", start)?;
    let g_list = claim(&app, "alpha", "rec_list", start)?;

    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "report_progress",
        &json!({"task_id":"rec_prog","lease_token":g_prog["lease_token"],"summary":"step1"}),
        0,
        || start + 10_000,
    )?;
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "workspace_read_chunk",
        &json!({"task_id":"rec_io","lease_token":g_io["lease_token"],"root":"workspace","rel_path":"doc.txt","offset":0,"length":4}),
        0,
        || start + 10_000,
    )?;
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "workspace_list",
        &json!({"task_id":"rec_list","lease_token":g_list["lease_token"],"root":"workspace"}),
        0,
        || start + 10_000,
    )?;

    for id in ["rec_prog", "rec_io", "rec_list"] {
        let rec = claim(&app, "alpha", id, start + 200_000)?;
        assert_eq!(rec["recovered"], true);
        assert_eq!(rec["lease_generation"], 2);
    }
    assert_eq!(read(&app, "task:rec_io")?["dot_had_io_activity"], true);

    tick(&app, start + 500_000)?;
    for id in ["rec_prog", "rec_io", "rec_list"] {
        let row = read(&app, &format!("task:{id}"))?;
        assert_eq!(row["slot_id"], "alpha", "{id} must stay on alpha");
        assert_eq!(row["internal_phase"], "claimed_by_model");
    }
    tick(&app, start + 1_200_000)?;
    assert_eq!(
        app.read(|tx| tx.get("stalled:dot:alpha"))?
            .and_then(|record| record["consecutive_stalled"].as_u64())
            .unwrap_or_default(),
        0
    );
    Ok(())
}

#[test]
fn first_report_timeout_and_workspace_list_are_mutually_exclusive_under_concurrency() -> Result<()> {
    for round in 0..8 {
        let (_dir, app) = test_app()?;
        let ws = tempfile::tempdir()?;
        std::fs::write(ws.path().join("f.txt"), b"x")?;
        let start = now();
        account(&app, "alpha", true)?;
        account(&app, "beta", true)?;
        app.write(|tx| {
            tx.save_task(&json!({
                "id":"race_list","task_id":"race_list","name":"race_list",
                "slot_id":"alpha","queue":"alpha_q","provider":"dot",
                "internal_phase":"queued","status":"queued","model":"gpt-6.2-astra",
                "subagent_count":1,"message_seq":0,"lease_generation":0,"revision":1,
                "created_at":start,"manifest":[],"inbox_manifest":[],
                "workspace":{"root_path":ws.path(),"access":"ro"}
            }))
        })?;
        let grant = claim(&app, "alpha", "race_list", start)?;
        let lease = grant["lease_token"].as_str().unwrap().to_owned();
        let race = Barrier::new(2);
        let list_res = std::thread::scope(|threads| {
            let worker = threads.spawn(|| {
                race.wait();
                call_with_clock(
                    &app,
                    &json!({"principal_id":"alpha"}),
                    "workspace_list",
                    &json!({"task_id":"race_list","lease_token":lease,"root":"workspace"}),
                    0,
                    || start + 300_000,
                )
            });
            race.wait();
            maintain_with_clock(&app, || start + 300_000).unwrap();
            worker.join().unwrap()
        });
        let row = read(&app, "task:race_list")?;
        if list_res.is_ok() {
            assert_eq!(
                row["slot_id"], "alpha",
                "round {round}: workspace_list succeeded so task must NOT be rerouted"
            );
            assert_eq!(row["internal_phase"], "claimed_by_model");
        } else {
            assert_eq!(list_res.unwrap_err().to_string(), "TASK_NOT_FOUND");
            assert_eq!(row["slot_id"], "beta");
            assert_eq!(row["internal_phase"], "queued");
        }
    }
    Ok(())
}

#[test]
fn first_report_timeout_on_new_task_does_not_flag_slot_kept_alive_by_peer_task() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    app.write(|tx| {
        for slot in ["alpha", "beta"] {
            let queue = format!("{slot}_q");
            tx.put(
                &format!("acct:{slot}"),
                &json!({
                    "principal_id":slot,"provider":"dot","enabled":true,"queue":queue,
                    "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                    "soft_cap":4,"hard_cap":4
                }),
            )?;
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
                    "generation":"first","expires_at":start+86_400_000,"verified_at":start
                }),
            )?;
        }
        Ok(())
    })?;
    enqueue(&app, "peer", "alpha", start)?;
    let peer_grant = claim(&app, "alpha", "peer", start)?;
    enqueue(&app, "stalled", "alpha", start + 60_000)?;
    claim(&app, "alpha", "stalled", start + 60_000)?;

    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "heartbeat_task",
        &json!({"task_id":"peer","lease_token":peer_grant["lease_token"]}),
        0,
        || start + 120_000,
    )?;

    tick(&app, start + 360_000)?;
    assert_eq!(read(&app, "task:stalled")?["slot_id"], "beta");
    let alpha = read(&app, "acct:alpha")?;
    assert!(!recommended(&alpha, start + 360_000));
    assert_eq!(read(&app, "stalled:dot:alpha")?["consecutive_stalled"], 0);
    Ok(())
}

#[tokio::test]
async fn set_account_state_cooldown_never_hijacks_claimed_task_or_overwrites_cooldown()
-> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now().saturating_sub(400_000);
    app.write(|tx| {
        for slot in ["alpha", "beta"] {
            let queue = format!("{slot}_q");
            tx.put(
                &format!("acct:{slot}"),
                &json!({
                    "principal_id":slot,"provider":"dot","enabled":true,"queue":queue,
                    "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                    "soft_cap":4,"hard_cap":4
                }),
            )?;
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
                    "generation":"first","expires_at":now()+86_400_000,"verified_at":start
                }),
            )?;
        }
        tx.put(
            "stalled:dot:alpha",
            &json!({"consecutive_stalled":1,"reset_generation":0}),
        )
    })?;
    enqueue(&app, "claimed_old", "alpha", start)?;
    claim(&app, "alpha", "claimed_old", start)?;
    enqueue(&app, "queued_fresh", "alpha", now().saturating_sub(10_000))?;

    let resp = local::call(
        &app,
        "pool_manage",
        &json!({
            "action":"set_account_state","principal_id":"alpha",
            "state":"cooldown","cooldown_seconds":300
        }),
    )
    .await?;
    let returned_until = resp["cooldown_until"].as_u64().unwrap();
    let stored = read(&app, "acct:alpha")?;
    assert_eq!(stored["cooldown_until"], returned_until);
    assert!(stored.get("cooldown_reason").is_none());
    assert!(!recommended(&stored, now()));
    assert_eq!(read(&app, "task:claimed_old")?["slot_id"], "alpha");
    assert_eq!(read(&app, "task:claimed_old")?["internal_phase"], "claimed_by_model");
    assert_eq!(read(&app, "task:queued_fresh")?["slot_id"], "beta");
    Ok(())
}

#[test]
fn first_report_reroute_cleans_reminder_partial_present_and_keeps_bell_ntp_safe() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    account(&app, "alpha", true)?;
    account(&app, "beta", true)?;
    enqueue(&app, "near_rem", "alpha", start)?;
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "claim_task",
        &json!({"task_id":"near_rem","lease_seconds":330}),
        0,
        || start,
    )?;
    maintain_with_clock(&app, || start + 300_000)?;
    let moved = read(&app, "task:near_rem")?;
    assert_eq!(moved["slot_id"], "beta");
    assert_eq!(moved["internal_phase"], "queued");
    assert!(moved.get("partial_present").is_none());
    assert!(moved["available_at"].is_null());
    assert_eq!(
        crate::events::deliver_due_for_test(&app, start + 295_000, 200)?,
        1
    );
    Ok(())
}

#[test]
fn three_stalls_two_seconds_apart_still_flag_slot_after_auto_cooldown() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    app.write(|tx| {
        for slot in ["alpha", "beta"] {
            let queue = format!("{slot}_q");
            tx.put(
                &format!("acct:{slot}"),
                &json!({
                    "principal_id":slot,"provider":"dot","enabled":true,"queue":queue,
                    "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                    "soft_cap":6,"hard_cap":6
                }),
            )?;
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
                    "generation":"first","expires_at":start+86_400_000,"verified_at":start
                }),
            )?;
        }
        Ok(())
    })?;
    for (idx, id) in ["j1", "j2", "j3"].into_iter().enumerate() {
        enqueue(&app, id, "alpha", start)?;
        claim(&app, "alpha", id, start + idx as u64 * 2_000)?;
    }
    tick(&app, start + 300_000)?;
    assert_eq!(read(&app, "task:j1")?["slot_id"], "beta");
    tick(&app, start + 302_000)?;
    assert_eq!(read(&app, "task:j2")?["slot_id"], "beta");
    let cooled = read(&app, "acct:alpha")?;
    assert_eq!(cooled["cooldown_reason"], "auto_stalled_cooldown");
    assert!(!recommended(&cooled, start + 302_000));
    tick(&app, start + 304_000)?;
    assert_eq!(read(&app, "task:j3")?["slot_id"], "beta");
    let alpha = read(&app, "acct:alpha")?;
    assert!(recommended(&alpha, start + 304_000));
    assert!(super::is_suspect_sub_id(&alpha, "sub_alpha"));
    Ok(())
}

#[test]
fn recovered_gen2_silent_stall_can_reroute_and_still_second_hop_if_next_slot_silent() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    for slot in ["alpha", "beta", "gamma"] {
        account(&app, slot, true)?;
    }
    enqueue(&app, "rec_hop", "alpha", start)?;
    claim(&app, "alpha", "rec_hop", start)?;
    let rec = claim(&app, "alpha", "rec_hop", start + 50_000)?;
    assert_eq!(rec["lease_generation"], 2);
    tick(&app, start + 350_000)?;
    let hop1 = read(&app, "task:rec_hop")?;
    assert_eq!(hop1["slot_id"], "beta");
    assert_eq!(hop1["lease_generation"], 2);
    assert_eq!(hop1["dot_first_report_rerouted_gen"], 2);
    assert_eq!(hop1["reroute_count"], 1);
    tick(&app, start + 350_000 + 90_000)?;
    tick(&app, start + 350_000 + 240_000)?;
    tick(&app, start + 350_000 + 270_000)?;
    let hop2 = read(&app, "task:rec_hop")?;
    assert_eq!(hop2["slot_id"], "gamma");
    assert_eq!(hop2["reroute_count"], 2);
    assert_eq!(hop2["dot_previous_slots"], json!(["alpha", "beta"]));
    Ok(())
}

fn list_at_clock(app: &App, slot: &str, at: u64) -> Result<Value> {
    call_with_clock(
        app,
        &json!({"principal_id":slot}),
        "list_tasks",
        &json!({"queue":format!("{slot}_q"),"status":"queued"}),
        0,
        || at,
    )
}

#[tokio::test]
async fn poll_ledger_tracks_list_tasks_real_subscribe_errors_and_hotswap_continuity() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let cfg = json!({"logical_ingress_urls":["https://gateway.example.com"]});
    let t0 = now();
    let app = App::open(dir.path(), cfg.clone())?;
    account(&app, "alpha", true)?;

    // Healthy cold slot omits null poll fields and default "healthy" diagnosis to keep compact wire budget
    let before = local::call(&app, "pool_status", &json!({"include_slots":true})).await?;
    let a0 = &before["slots"][0]["subscription"];
    assert!(a0.get("last_poll_at").is_none());
    assert!(a0.get("poll_idle_sec").is_none());
    assert!(a0.get("diagnosis").is_none());

    list_at_clock(&app, "alpha", t0 + 5_000)?;
    let mid = local::call(&app, "pool_status", &json!({"include_slots":true})).await?;
    let a1 = &mid["slots"][0]["subscription"];
    assert_eq!(a1["last_poll_at"], t0 + 5_000);
    assert!(a1["poll_idle_sec"].is_u64());
    assert!(a1.get("diagnosis").is_none());

    // Real events::rpc invalid URL & non_public_address errors map to callback_rejected
    let principal = read(&app, "acct:alpha")?;
    let bad_url_err = crate::events::rpc(
        &app,
        &principal,
        "events/subscribe",
        &json!({
            "name":"task.available",
            "arguments":{"queue":"alpha_q"},
            "delivery":{"mode":"webhook","url":"http://127.0.0.1/events"}
        }),
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(!bad_url_err.is_empty());
    assert_eq!(
        super::poll_ledger::sanitize_error_code("timeout"),
        "network_error"
    );
    assert_eq!(
        super::poll_ledger::sanitize_error_code("dns_failed"),
        "network_error"
    );
    assert_eq!(
        super::poll_ledger::sanitize_error_code("non_public_address"),
        "callback_rejected"
    );
    assert_eq!(
        super::poll_ledger::sanitize_error_code("response_too_large"),
        "response_rejected"
    );

    maintain_with_clock(&app, || t0 + 6_000)?;
    let orig_started = app.dot_polls.started_at();

    // Quick hotswap reopen (<5m gap) preserves observed_since and persisted poll & subscribe error
    drop(app);
    let reopened = App::open(dir.path(), cfg.clone())?;
    assert_eq!(reopened.dot_polls.started_at(), orig_started);
    let after = local::call(&reopened, "pool_status", &json!({"include_slots":true})).await?;
    let a2 = &after["slots"][0]["subscription"];
    assert_eq!(a2["last_poll_at"], t0 + 5_000);
    assert_eq!(a2["last_subscribe_error"], "callback_rejected");

    // Success clears error and persists cleanly across a second reopen; same-ms late error cannot overwrite
    let ok_ts = now() + 5_000;
    reopened.dot_polls.record_subscribe_ok("alpha", ok_ts);
    reopened
        .dot_polls
        .record_subscribe_error("alpha", ok_ts, "challenge_failed");
    maintain_with_clock(&reopened, || ok_ts + 70_000)?;
    drop(reopened);

    let reopened2 = App::open(dir.path(), cfg)?;
    let cleared = local::call(
        &reopened2,
        "pool_manage",
        &json!({"action":"list_accounts","provider":"dot"}),
    )
    .await?;
    let a3 = &cleared["accounts"][0]["subscription"];
    assert_eq!(a3["last_subscribe_at"], ok_ts);
    assert!(a3.get("last_subscribe_error").is_none());
    Ok(())
}

#[tokio::test]
async fn reprobe_breaks_24h_deadlock_with_single_slot_cap_priority_and_first_report_unlock()
-> Result<()> {
    let (_dir, app) = test_app()?;
    let stamp = now();
    let suspect_at = stamp.saturating_sub(20 * 60_000);
    app.write(|tx| {
        for (slot, soft, hard, priority, suspect) in [
            ("alpha", 3, 6, 0, true),
            ("beta", 5, 6, 0, false),
            ("low_prio_suspect", 3, 6, 5, true),
            ("soft_zero_suspect", 0, 1, 0, true),
        ] {
            let queue = format!("{slot}_q");
            let mut acct = json!({
                "principal_id":slot,"provider":"dot","enabled":true,"queue":queue,
                "models":["gpt-6.2-astra"],"scopes":["read","work","subscribe"],
                "soft_cap":soft,"hard_cap":hard,"weight":3,"priority":priority
            });
            if suspect {
                acct["dot_suspect_at"] = json!(suspect_at);
                acct["dot_suspect_updated_at"] = json!(suspect_at);
                acct["dot_reprobe_failures"] = json!(0);
                acct["dot_reprobe_next_at"] = json!(suspect_at + 15 * 60_000);
                acct["dot_suspect_sub_ids"] = json!([format!("sub_{slot}")]);
            }
            tx.put(&format!("acct:{slot}"), &acct)?;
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
                    "generation":"first","expires_at":stamp+86_400_000,"verified_at":stamp
                }),
            )?;
        }
        Ok(())
    })?;

    let list_res = local::call(
        &app,
        "pool_manage",
        &json!({"action":"list_accounts","provider":"dot"}),
    )
    .await?;
    let alpha_view = list_res["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["principal_id"] == "alpha")
        .unwrap();
    assert_eq!(
        alpha_view["subscription"]["diagnosis"],
        "suspect_reprobe_ready"
    );

    // Multi-unit (subagent_count=2) must NOT trigger reprobe promotion
    let multi = local::call(
        &app,
        "swarm_spawn",
        &json!({"provider":"dot","model":"gpt-6.2-astra","prompt":"heavy","subagent_count":2}),
    )
    .await?;
    assert_eq!(
        read(&app, &format!("task:{}", multi["task_id"].as_str().unwrap()))?["slot_id"],
        "beta"
    );

    // Batch of 3 single-unit tasks: alpha gets EXACTLY 1 reprobe task;
    // low_prio_suspect (priority=5) and soft_zero_suspect (soft_cap=0) must NOT jump ahead of healthy beta!
    let batch = local::call(
        &app,
        "swarm_spawn",
        &json!({
            "workers": [
                {"provider":"dot","model":"gpt-6.2-astra","prompt":"p1"},
                {"provider":"dot","model":"gpt-6.2-astra","prompt":"p2"},
                {"provider":"dot","model":"gpt-6.2-astra","prompt":"p3"}
            ]
        }),
    )
    .await?;
    let mut slots = Vec::new();
    let mut alpha_task = None;
    for t in batch["tasks"].as_array().unwrap() {
        let tid = t["task_id"].as_str().unwrap().to_owned();
        let slot = read(&app, &format!("task:{tid}"))?["slot_id"]
            .as_str()
            .unwrap()
            .to_owned();
        if slot == "alpha" {
            alpha_task = Some(tid);
        }
        slots.push(slot);
    }
    assert_eq!(slots.iter().filter(|s| s.as_str() == "alpha").count(), 1);
    assert_eq!(slots.iter().filter(|s| s.as_str() == "beta").count(), 2);

    // Claiming holds single-slot cap until first report arrives, then unlocks full capacity
    let tid = alpha_task.unwrap();
    let grant = claim(&app, "alpha", &tid, now())?;
    let mid_list = local::call(
        &app,
        "pool_manage",
        &json!({"action":"list_accounts","provider":"dot"}),
    )
    .await?;
    let alpha_mid = mid_list["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["principal_id"] == "alpha")
        .unwrap();
    assert_eq!(alpha_mid["soft_free"], 0);
    assert_eq!(alpha_mid["hard_free"], 0);

    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "report_progress",
        &json!({"task_id":tid,"lease_token":grant["lease_token"],"percent":15,"summary":"alive"}),
        0,
        now,
    )?;
    let after = local::call(
        &app,
        "pool_manage",
        &json!({"action":"list_accounts","provider":"dot"}),
    )
    .await?;
    let alpha_after = after["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["principal_id"] == "alpha")
        .unwrap();
    assert!(alpha_after["subscription"].get("diagnosis").is_none());
    assert_eq!(alpha_after["soft_free"], 2);
    assert_eq!(alpha_after["hard_free"], 5);
    Ok(())
}

fn claim_and_finish(app: &App, slot: &str, id: &str, at: u64) -> Result<()> {
    let g = claim(app, slot, id, at)?;
    call_with_clock(
        app,
        &json!({"principal_id":slot}),
        "complete_task",
        &json!({"task_id":id,"lease_token":g["lease_token"],"result":{"ok":true}}),
        0,
        || at + 1_000,
    )?;
    Ok(())
}

#[test]
fn reprobe_backoff_ladder_24h_boundary_unclaimed_and_poll_wake() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = app.dot_polls.started_at();
    for slot in ["alpha", "beta"] {
        account(&app, slot, true)?;
    }
    app.write(|tx| {
        let mut beta = tx.require("acct:beta")?;
        beta["soft_cap"] = json!(6);
        beta["hard_cap"] = json!(6);
        tx.put("acct:beta", &beta)?;
        for slot in ["alpha", "beta"] {
            let mut sub = tx.require(&format!("subscription:sub_{slot}"))?;
            sub["expires_at"] = json!(start + 48 * 3_600_000);
            tx.put(&format!("subscription:sub_{slot}"), &sub)?;
        }
        Ok(())
    })?;

    // 1st failure: suspect_at = t1, avoid = t1 + 15m, failures = 0
    let t1 = start + 270_000;
    enqueue(&app, "j1", "alpha", start)?;
    tick(&app, start + 240_000)?;
    tick(&app, t1)?;
    assert_eq!(read(&app, "task:j1")?["slot_id"], "beta");
    claim_and_finish(&app, "beta", "j1", t1 + 1_000)?;
    let a1 = read(&app, "acct:alpha")?;
    assert_eq!(a1["dot_suspect_at"], t1);
    assert_eq!(super::reprobe_failures(&a1), 0);
    assert_eq!(avoid_until(&a1), t1 + 15 * 60_000);
    // Even after 65m quiet night with failures==0, first reprobe attempt is still preserved
    assert!(super::reprobe_promote_ready(
        &a1,
        None,
        start,
        t1 + 70 * 60_000
    ));

    // 2nd failure: failures = 1, backoff = 30m
    let t2_start = t1 + 15 * 60_000;
    let t2 = t2_start + 270_000;
    enqueue(&app, "j2", "alpha", t2_start)?;
    tick(&app, t2_start + 240_000)?;
    tick(&app, t2)?;
    assert_eq!(read(&app, "task:j2")?["slot_id"], "beta");
    claim_and_finish(&app, "beta", "j2", t2 + 1_000)?;
    let a2 = read(&app, "acct:alpha")?;
    assert_eq!(a2["dot_suspect_at"], t1);
    assert_eq!(super::reprobe_failures(&a2), 1);
    assert_eq!(avoid_until(&a2), t2 + 30 * 60_000);

    // V2.2.20: without 30m cron, once 30m backoff expires it unlocks half-open reprobe without waiting for a new poll!
    let t_after_30 = t2 + 30 * 60_000;
    assert!(super::reprobe_promote_ready(&a2, None, start, t_after_30));
    assert_eq!(
        super::diagnosis(&a2, true, None, start, t_after_30),
        "suspect_reprobe_ready"
    );

    // 3rd failure: failures = 2, backoff = 60m
    let t3_start = t_after_30;
    let t3 = t3_start + 270_000;
    enqueue(&app, "j3", "alpha", t3_start)?;
    tick(&app, t3_start + 240_000)?;
    tick(&app, t3)?;
    assert_eq!(read(&app, "task:j3")?["slot_id"], "beta");
    claim_and_finish(&app, "beta", "j3", t3 + 1_000)?;
    let a3 = read(&app, "acct:alpha")?;
    assert_eq!(super::reprobe_failures(&a3), 2);
    assert_eq!(avoid_until(&a3), t3 + 60 * 60_000);

    // 4th failure: failures = 3, backoff = 120m (ladder extends 240m/480m up to ~13.5h cooldown)
    let t4_start = t3 + 60 * 60_000;
    let t4 = t4_start + 270_000;
    enqueue(&app, "j4", "alpha", t4_start)?;
    tick(&app, t4_start + 240_000)?;
    tick(&app, t4)?;
    assert_eq!(read(&app, "task:j4")?["slot_id"], "beta");
    claim_and_finish(&app, "beta", "j4", t4 + 1_000)?;
    let a4 = read(&app, "acct:alpha")?;
    assert_eq!(super::reprobe_failures(&a4), 3);
    assert_eq!(avoid_until(&a4), t4 + 120 * 60_000);
    assert!(recommended(&a4, t4 + 60 * 60_000));
    assert_eq!(
        super::diagnosis(&a4, true, None, start, t4 + 60 * 60_000),
        "suspect_avoiding"
    );
    assert_eq!(
        super::diagnosis(&a4, true, None, start, avoid_until(&a4)),
        "suspect_reprobe_ready"
    );

    // V2.2.20: 65m quiet idle is NEVER mislabeled cloud_background_stalled
    let t_65m = t1 + 65 * 60_000;
    assert!(!super::is_cloud_background_stalled(&a2, None, start, t_65m));

    // Polling list_tasks updates poll_ledger cleanly while keeping reprobe ready after backoff
    list_at_clock(&app, "alpha", t_65m + 1_000)?;
    let poll = app.dot_polls.snapshot_all().get("alpha").cloned();
    assert!(!super::is_cloud_background_stalled(
        &a2,
        poll.as_ref(),
        start,
        t_65m + 2_000
    ));
    assert!(super::reprobe_promote_ready(
        &a2,
        poll.as_ref(),
        start,
        t_65m + 2_000
    ));
    Ok(())
}

#[test]
fn single_slot_unclaimed_expiry_also_advances_reprobe_backoff() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    account(&app, "alpha", true)?;

    // Put alpha into suspicion (failures = 0, avoid = start + 15m), then single-slot reprobe expires at 900s
    app.write(|tx| {
        let mut alpha = tx.require("acct:alpha")?;
        alpha["dot_suspect_at"] = json!(start);
        alpha["dot_suspect_updated_at"] = json!(start);
        alpha["dot_reprobe_failures"] = json!(0);
        alpha["dot_reprobe_next_at"] = json!(start + 15 * 60_000);
        tx.put("acct:alpha", &alpha)
    })?;

    let t2_start = start + 15 * 60_000;
    enqueue(&app, "solo_reprobe", "alpha", t2_start)?;
    tick(&app, t2_start + 240_000)?;
    tick(&app, t2_start + 900_000)?;
    let a2 = read(&app, "acct:alpha")?;
    assert_eq!(super::reprobe_failures(&a2), 1);
    assert_eq!(avoid_until(&a2), t2_start + 900_000 + 30 * 60_000);
    Ok(())
}

#[test]
fn claimed_reprobe_recovery_stall_preserves_backoff_and_release_clears_pending() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    for slot in ["alpha", "beta"] {
        account(&app, slot, true)?;
    }
    app.write(|tx| {
        let mut beta = tx.require("acct:beta")?;
        beta["soft_cap"] = json!(6);
        beta["hard_cap"] = json!(6);
        tx.put("acct:beta", &beta)?;
        for slot in ["alpha", "beta"] {
            let mut sub = tx.require(&format!("subscription:sub_{slot}"))?;
            sub["expires_at"] = json!(start + 48 * 3_600_000);
            tx.put(&format!("subscription:sub_{slot}"), &sub)?;
        }
        Ok(())
    })?;

    // Initial silent failure puts alpha in suspicion (failures = 0)
    let t1 = start + 270_000;
    enqueue(&app, "j1", "alpha", start)?;
    tick(&app, start + 240_000)?;
    tick(&app, t1)?;
    assert_eq!(read(&app, "task:j1")?["slot_id"], "beta");
    claim_and_finish(&app, "beta", "j1", t1 + 1_000)?;
    assert_eq!(super::reprobe_failures(&read(&app, "acct:alpha")?), 0);

    // At t1 + 15m, alpha claims reprobe task j2, then executes a recovery claim (shifting lease_recovered_at)
    // and still stalls 300s without first report -> MUST still carry failures=1 & sub_ids & 30m backoff!
    let t_claim = t1 + 15 * 60_000;
    enqueue(&app, "j2", "alpha", t_claim)?;
    claim(&app, "alpha", "j2", t_claim)?;
    let rec = claim(&app, "alpha", "j2", t_claim + 20_000)?;
    assert_eq!(rec["recovered"], true);
    let mid = read(&app, "acct:alpha")?;
    assert_eq!(mid["dot_reprobe_pending_task_id"], "j2");
    assert_eq!(mid["dot_reprobe_pending_failures"], 1);

    tick(&app, t_claim + 20_000 + 300_000)?;
    assert_eq!(read(&app, "task:j2")?["slot_id"], "beta");
    let after = read(&app, "acct:alpha")?;
    assert!(recommended(&after, t_claim + 320_000));
    assert_eq!(after["dot_suspect_at"], t1);
    assert_eq!(super::reprobe_failures(&after), 1);
    assert!(super::is_suspect_sub_id(&after, "sub_alpha"));
    assert_eq!(avoid_until(&after), t_claim + 320_000 + 30 * 60_000);

    let t_rel = avoid_until(&after);
    enqueue(&app, "j3", "alpha", t_rel)?;
    let g3 = claim(&app, "alpha", "j3", t_rel)?;
    assert!(super::has_pending_reprobe(&read(&app, "acct:alpha")?, t_rel));
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "release_task",
        &json!({"task_id":"j3","lease_token":g3["lease_token"],"error":{"code":"NEEDS_LOCAL_VERIFICATION"}}),
        0,
        || t_rel + 5_000,
    )?;
    assert!(!super::has_pending_reprobe(
        &read(&app, "acct:alpha")?,
        t_rel + 5_000
    ));
    let released = read(&app, "acct:alpha")?;
    assert_eq!(released["dot_suspect_at"], t1);
    assert_eq!(super::reprobe_failures(&released), 2);
    assert_eq!(avoid_until(&released), t_rel + 5_000 + 60 * 60_000);
    Ok(())
}

#[tokio::test]
async fn swarm_send_on_claimed_reprobe_does_not_clear_pending_or_escape_backoff() -> Result<()> {
    let (_dir, app) = test_app()?;
    let start = now();
    for slot in ["alpha", "beta"] {
        account(&app, slot, true)?;
    }
    app.write(|tx| {
        for slot in ["alpha", "beta"] {
            let mut acct = tx.require(&format!("acct:{slot}"))?;
            acct["soft_cap"] = json!(3);
            acct["hard_cap"] = json!(6);
            tx.put(&format!("acct:{slot}"), &acct)?;
            let mut sub = tx.require(&format!("subscription:sub_{slot}"))?;
            sub["expires_at"] = json!(start + 48 * 3_600_000);
            tx.put(&format!("subscription:sub_{slot}"), &sub)?;
        }
        Ok(())
    })?;

    // 1) Initial silent stall marks alpha suspect (failures = 0)
    let t1 = start + 270_000;
    enqueue(&app, "s1", "alpha", start)?;
    tick(&app, start + 240_000)?;
    tick(&app, t1)?;
    assert_eq!(read(&app, "task:s1")?["slot_id"], "beta");
    claim_and_finish(&app, "beta", "s1", t1 + 1_000)?;

    // 2) At t1 + 15m, alpha claims reprobe task s2 (ws_io is initialized with last_at: null)
    let t_claim = t1 + 15 * 60_000;
    enqueue(&app, "s2", "alpha", t_claim)?;
    claim(&app, "alpha", "s2", t_claim)?;
    assert!(super::has_pending_reprobe(
        &read(&app, "acct:alpha")?,
        t_claim
    ));

    // 3) Local caller sends a steer message via swarm_send (goes through app.file_write -> publish)
    //    MUST NOT clear dot_reprobe_pending_* just because ws_io object exists!
    let sent = local::call(
        &app,
        "swarm_send",
        &json!({"task_id": "s2", "message": "ping steer before first report"}),
    )
    .await?;
    assert_eq!(sent["ok"], true);
    let mid = read(&app, "acct:alpha")?;
    assert!(super::has_pending_reprobe(&mid, t_claim));
    assert_eq!(mid["dot_reprobe_pending_task_id"], "s2");
    assert_eq!(mid["dot_reprobe_pending_failures"], 1);

    // Effective cap must still stay pinned at (1, 1) -> 0 free while s2 is held
    let status = local::call(&app, "pool_status", &json!({"include_slots": true})).await?;
    let alpha_view = status["slots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["principal_id"] == "alpha")
        .unwrap();
    assert_eq!(alpha_view["soft_free"], 0);
    assert_eq!(alpha_view["hard_free"], 0);

    // 4) Because swarm_send incremented message_seq, 300s first-report reroute intentionally skips it;
    //    when its lease expires with zero remote activity, expiry MUST still inherit failures=1 & 30m backoff
    let deadline = read(&app, "task:s2")?["lease_expires_at"].as_u64().unwrap();
    tick(&app, deadline)?;
    assert_eq!(read(&app, "task:s2")?["internal_phase"], "expired");
    let after = read(&app, "acct:alpha")?;
    assert!(recommended(&after, deadline));
    assert_eq!(after["dot_suspect_at"], t1);
    assert_eq!(super::reprobe_failures(&after), 1);
    assert_eq!(avoid_until(&after), deadline + 30 * 60_000);
    Ok(())
}
