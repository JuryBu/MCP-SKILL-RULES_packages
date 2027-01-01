use super::{account, claim, enqueue, read};
use crate::lifecycle::{call_with_clock, doorbell, maintain_with_clock};
use crate::{App, now, test_app};
use anyhow::Result;
use serde_json::{Value, json};

fn trial() -> Result<(tempfile::TempDir, App, u64, Value)> {
    let (root, app) = test_app()?;
    let at = now();
    account(&app, "alpha", true)?;
    app.write(|tx| {
        let mut slot = tx.require("acct:alpha")?;
        slot["dot_suspect_at"] = json!(at - 900_000);
        slot["dot_suspect_sub_ids"] = json!(["sub_alpha"]);
        slot["soft_cap"] = json!(3);
        slot["hard_cap"] = json!(4);
        tx.put("acct:alpha", &slot)
    })?;
    enqueue(&app, "probe", "alpha", at)?;
    let claimed = claim(&app, "alpha", "probe", at)?;
    Ok((root, app, at, claimed))
}

fn report(app: &App, lease: &Value, at: u64, method: &str) -> Result<Value> {
    let mut args = json!({"task_id":"probe","lease_token":lease["lease_token"]});
    match method {
        "release_task" => {
            args["error"] = json!({"code":"TASK_FAILED","reason":"NEEDS_LOCAL_VERIFICATION"});
            args["partial_artifacts"] = json!([{"rel_path":"unverified.txt"}]);
        }
        "complete_task" => args["result"] = json!("finished"),
        "report_progress" => args["summary"] = json!("working"),
        _ => {}
    }
    call_with_clock(
        app,
        &json!({"principal_id":"alpha"}),
        method,
        &args,
        0,
        || at,
    )
}

#[test]
fn return_without_committed_output_restores_backoff_even_with_heartbeat_or_progress() -> Result<()>
{
    for signal in [None, Some("heartbeat_task"), Some("report_progress")] {
        let (_dir, app, at, lease) = trial()?;
        if let Some(method) = signal {
            report(&app, &lease, at + 1, method)?;
        }
        let before = read(&app, "acct:alpha")?;
        assert!(doorbell::has_pending_reprobe(&before, at));
        assert_ne!(before["dot_reprobe_pending_progress"], true);
        report(&app, &lease, at + 2, "release_task")?;
        let after = read(&app, "acct:alpha")?;
        assert!(doorbell::recommended(&after, at + 2));
        assert!(doorbell::is_suspect_sub_id(&after, "sub_alpha"));
        assert_eq!(after["dot_suspect_at"], at - 900_000);
        assert_eq!(doorbell::avoid_until(&after), at + 2 + 1_800_000);
        assert_eq!(
            app.dot_diag.report(&app, 24, 10)?["summary"]["reprobe_recovered"],
            0
        );
        assert_eq!(
            read(&app, "task:probe")?["error"]["reason_code"],
            "NEEDS_LOCAL_VERIFICATION"
        );
    }
    Ok(())
}

#[test]
fn a_different_task_or_an_old_generation_cannot_prove_the_trial_was_successful() -> Result<()> {
    let (_dir, app, at, first) = trial()?;
    let old = read(&app, "task:probe")?;
    let second = claim(&app, "alpha", "probe", at + 1)?;
    assert_eq!(second["recovered"], true);
    assert!(report(&app, &first, at + 2, "complete_task").is_err());
    app.write(|tx| {
        for id in ["unrelated", "probe"] {
            let mut late = old.clone();
            late["id"] = json!(id);
            if id == "unrelated" {
                late["lease_generation"] = second["lease_generation"].clone();
            }
            late["internal_phase"] = json!("completed");
            crate::lifecycle::reset_stalled_on_activity(tx, &late, at + 3)?;
        }
        Ok(())
    })?;
    let pending = read(&app, "acct:alpha")?;
    assert_eq!(pending["dot_reprobe_pending_task_id"], "probe");
    assert_eq!(
        pending["dot_reprobe_pending_generation"],
        second["lease_generation"]
    );
    assert_eq!(
        app.dot_diag.report(&app, 24, 10)?["summary"]["reprobe_recovered"],
        0
    );
    report(&app, &second, at + 4, "complete_task")?;
    assert!(!doorbell::has_pending_reprobe(
        &read(&app, "acct:alpha")?,
        at + 4
    ));
    assert_eq!(
        app.dot_diag.report(&app, 24, 10)?["summary"]["reprobe_recovered"],
        1
    );
    Ok(())
}

#[test]
fn partial_delivery_and_rate_limit_do_not_erase_the_manifest_or_cooldown() -> Result<()> {
    let (_dir, app, at, lease) = trial()?;
    app.write(|tx| {
        let mut task = tx.require("task:probe")?;
        task["manifest"] = json!([{"rel_path":"draft.txt","bytes":5,"sha256":crate::sha("draft")}]);
        tx.put("task:probe", &task)
    })?;
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "release_task",
        &json!({
            "task_id":"probe","lease_token":lease["lease_token"],"error":{"code":429}
        }),
        0,
        || at + 1,
    )?;
    let current = read(&app, "acct:alpha")?;
    assert_eq!(current["cooldown_until"], at + 300_001);
    assert!(!doorbell::has_pending_reprobe(&current, at + 1));
    assert!(!doorbell::recommended(&current, at + 1));
    assert_eq!(
        read(&app, "task:probe")?["manifest"][0]["rel_path"],
        "draft.txt"
    );
    Ok(())
}

async fn free_slots(app: &App) -> Result<u64> {
    let view = crate::local::call(app, "pool_status", &json!({"include_slots":true})).await?;
    let slot = view["slots"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["principal_id"] == "alpha")
        .unwrap();
    Ok(slot["hard_free"].as_u64().unwrap())
}

#[tokio::test]
async fn only_progress_of_the_current_trial_opens_capacity_and_no_output_reinstates_avoidance()
-> Result<()> {
    let (_dir, app, at, lease) = trial()?;
    for signal in ["heartbeat_task", "report_progress"] {
        report(&app, &lease, at + 1, signal)?;
        assert_eq!(free_slots(&app).await?, 0);
    }
    call_with_clock(
        &app,
        &json!({"principal_id":"alpha"}),
        "report_progress",
        &json!({"task_id":"probe","lease_token":lease["lease_token"],"percent":15,"summary":"alive"}),
        0,
        || at + 2,
    )?;
    assert_eq!(free_slots(&app).await?, 3);
    let next = claim(&app, "alpha", "probe", at + 3)?;
    assert_eq!(free_slots(&app).await?, 0);
    report(&app, &next, at + 4, "heartbeat_task")?;
    assert_eq!(free_slots(&app).await?, 0);
    report(&app, &next, at + 5, "release_task")?;
    assert_eq!(doorbell::reprobe_failures(&read(&app, "acct:alpha")?), 1);
    assert_eq!(free_slots(&app).await?, 0);
    Ok(())
}

#[tokio::test]
async fn local_cancel_restores_the_previous_trial_without_charging_a_failure() -> Result<()> {
    let (_dir, app, at, _grant) = trial()?;
    let released = crate::local::call(
        &app,
        "swarm_release",
        &json!({"task_ids":["probe"],"cancel_running":true}),
    )
    .await?;
    assert_eq!(released["tasks"][0]["released"], true);
    let slot = read(&app, "acct:alpha")?;
    assert!(!doorbell::has_pending_reprobe(&slot, now()));
    assert_eq!(slot["dot_suspect_at"], at - 900_000);
    assert_eq!(doorbell::reprobe_failures(&slot), 0);
    assert!(doorbell::reprobe_promote_ready(&slot, None, at, now()));
    assert_eq!(free_slots(&app).await?, 1);
    enqueue(&app, "another", "alpha", now())?;
    claim(&app, "alpha", "another", now())?;
    let again = read(&app, "acct:alpha")?;
    assert_eq!(again["dot_reprobe_pending_task_id"], "another");
    assert_eq!(again["dot_reprobe_pending_failures"], 1);
    Ok(())
}

#[test]
fn heartbeat_alone_does_not_clear_a_trial_that_expires() -> Result<()> {
    let (_dir, app, at, lease) = trial()?;
    report(&app, &lease, at + 1, "heartbeat_task")?;
    let expires = read(&app, "task:probe")?["lease_expires_at"]
        .as_u64()
        .unwrap();
    maintain_with_clock(&app, || expires)?;
    let slot = read(&app, "acct:alpha")?;
    assert_eq!(doorbell::reprobe_failures(&slot), 1);
    assert_eq!(slot["dot_suspect_at"], at - 900_000);
    Ok(())
}
