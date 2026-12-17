use super::fresh_slot;
use crate::{lifecycle, local::call, now, test_app};
use anyhow::Result;
use serde_json::{Value, json};
use std::sync::Arc;

fn queued(id: &str) -> Value {
    json!({"id":id,"task_id":id,"name":id,"provider":"gemini_web","mode":"task",
        "model":"4_carbon","internal_phase":"queued","slot_id":"src","queue":"src-q",
        "status":"queued","lease_generation":0,"message_seq":0,"revision":1,
        "created_at":now(),"manifest":[],"inbox_manifest":[{"rel_path":"example.txt"}]})
}

#[test]
fn only_initial_unsent_business_is_movable() {
    let initial = queued("initial");
    assert_eq!(fresh_slot(&initial), Some("src"));
    for (field, value) in [
        ("purpose", json!("speed_sample")),
        ("provider", json!("dot")),
        ("mode", json!("invalid")),
        ("model", json!("other")),
        ("lease_generation", json!(2)),
        ("lease_generation", Value::Null),
        ("message_seq", json!(1)),
        ("runner_id", json!("runner")),
        ("runner_gates", json!({"0":{}})),
        ("send_permitted_at", json!(7)),
        ("claimed_at", json!(8)),
        ("steers", json!([{"message_seq":1}])),
        ("internal_phase", json!("unknown_needs_reconcile")),
    ] {
        let mut changed = initial.clone();
        changed[field] = value;
        assert!(fresh_slot(&changed).is_none(), "{field}");
    }
}

#[tokio::test]
async fn pending_lock_keeps_identity_and_six_followers_share_real_capacity() -> Result<()> {
    let (_dir, mut app) = test_app()?;
    Arc::make_mut(&mut app.config)["early_close_verified"] = json!(true);
    for (slot, cap) in [("src", 7), ("dst", 2)] {
        call(
            &app,
            "pool_manage",
            &json!({"action":"add_account","provider":"gemini_web","principal_id":slot,
                "queue":format!("{slot}-q"),"scopes":["work"],"models":["4_carbon"],
                "soft_cap":cap,"hard_cap":cap}),
        )
        .await?;
    }
    let mut runner = json!({"online_until":now()+60_000,"heartbeat_seq":1,
        "avail_ram_mb":4096,"admit_new_dispatch":true,"max_browser_pages":1,
        "slots":[{"slot_id":"src","state":"ready"},{"slot_id":"dst","state":"ready"}]});
    app.write(|tx| {
        tx.put(
            "device:test",
            &json!({"enabled":true,"machine_role":"training","slots":["src","dst"]}),
        )?;
        tx.put("runner:test", &runner)?;
        let mut blocked = queued("blocked");
        blocked["internal_phase"] = json!("unknown_needs_reconcile");
        blocked["lease_generation"] = json!(1);
        blocked["send_permitted_at"] = json!(now());
        tx.save_task(&blocked)?;
        for index in 0..6 {
            tx.save_task(&queued(&format!("row{index}")))?;
        }
        Ok(())
    })?;
    let saved = app.read(|tx| tx.require("task:blocked"))?;
    let first = app.read(|tx| tx.require("task:row0"))?;
    let same_slot = |remaining: usize| -> Result<()> {
        app.read(|tx| {
            assert_eq!(saved, tx.require("task:blocked")?);
            assert_eq!(tx.scan("queue:src:")?.len(), remaining + 1);
            assert_eq!(tx.scan("queue:dst:")?.len(), 6 - remaining);
            Ok(())
        })
    };
    let assignment = app.try_assignment_lane().expect("lane");
    lifecycle::maintain(&app)?;
    drop(assignment);
    same_slot(6)?;
    for (key, value) in [
        ("drain", json!(true)),
        ("avail_ram_mb", json!(3000)),
        ("counters", json!({"browser_active_pages":1})),
        ("slots", json!([{"slot_id":"dst","state":"busy"}])),
        ("online_until", json!(1)),
    ] {
        let mut paused = runner.clone();
        paused[key] = value;
        app.write(|tx| tx.put("runner:test", &paused))?;
        lifecycle::maintain(&app)?;
        same_slot(6)?;
    }
    runner["admit_reason"] = json!("ok");
    app.write(|tx| tx.put("runner:test", &runner))?;
    for (key, value) in [
        ("models", json!(["4_neon"])),
        ("cooldown_until", json!(now() + 60_000)),
        ("enabled", json!(false)),
    ] {
        let eligible = app.read(|tx| tx.require("acct:dst"))?;
        let mut excluded = eligible.clone();
        excluded[key] = value;
        app.write(|tx| tx.put("acct:dst", &excluded))?;
        lifecycle::maintain(&app)?;
        same_slot(6)?;
        app.write(|tx| tx.put("acct:dst", &eligible))?;
    }
    lifecycle::maintain(&app)?;
    lifecycle::maintain(&app)?;
    same_slot(4)?;
    let moved = app.read(|tx| tx.require("task:row0"))?;
    assert_eq!(moved["slot_id"], "dst");
    assert_eq!(moved["queue"], "dst-q");
    assert_eq!(moved["revision"], 2);
    for field in [
        "cursor",
        "id",
        "inbox_manifest",
        "message_seq",
        "lease_generation",
    ] {
        assert_eq!(first[field], moved[field], "{field}");
    }
    assert_eq!(app.read(|tx| tx.require("task:row2"))?["slot_id"], "src");
    let reply = call(
        &app,
        "swarm_collect",
        &json!({"task_ids":["blocked"],"view":"summary"}),
    )
    .await?;
    assert_eq!(reply["tasks"][0]["error"]["blocked_same_slot"], 4);
    let browse = call(&app, "swarm_collect", &json!({})).await?;
    let rows = browse["rows"].as_array().expect("rows");
    let locked = rows.iter().find(|row| row[0] == "blocked").expect("locked");
    assert!(
        locked[10]
            .as_str()
            .is_some_and(|hint| hint.contains("阻塞同槽 4 单"))
    );
    Ok(())
}
