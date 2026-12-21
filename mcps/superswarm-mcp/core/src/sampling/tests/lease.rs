use super::super::dot;
use super::{MODEL, assert_clean, fixture, passage, remote, trigger};
use crate::{App, lifecycle, local, text};
use anyhow::Result;
use serde_json::{Value, json};

const MARKER: &str = "sample_lease_cap_sec";
const CAP_MS: u64 = 900_000;
const LONG_SEC: u64 = 3_600;

fn stored(app: &App, id: &str) -> Result<Value> {
    app.read(|tx| tx.require(&format!("task:{id}")))
}

fn claim(app: &App, id: &str, seconds: u64) -> Result<Value> {
    remote(
        app,
        "claim_task",
        json!({"task_id":id,"lease_seconds":seconds}),
    )
}

fn claimed_at(grant: &Value) -> u64 {
    grant["task"]["claimed_at"].as_u64().unwrap()
}

fn shift_lease_back(app: &App, id: &str, elapsed: u64) -> Result<()> {
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{id}"))?;
        for field in ["created_at", "claimed_at", "lease_expires_at"] {
            let shifted = task[field].as_u64().unwrap() - elapsed;
            task[field] = json!(shifted);
        }
        tx.save_task(&task)
    })
}

fn finish_first_with_measured_short_result(app: &App, first: &str) -> Result<()> {
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{first}"))?;
        dot::step(
            &mut task,
            "report_progress",
            &json!({"summary":"PROBE_READY","percent":5}),
            None,
        )?;
        dot::step(
            &mut task,
            "complete_task",
            &json!({"result":format!("{}\nPROBE_END_SHORT", passage(340))}),
            Some(2_000),
        )?;
        assert_eq!(task["measurement"]["quality_flag"], "ok");
        task["internal_phase"] = json!("completed");
        tx.save_task(&task)
    })
}

#[tokio::test]
async fn direct_dot_sample_caps_explicit_long_claim_but_keeps_shorter_claim() -> Result<()> {
    for (seconds, expected_ms) in [(LONG_SEC, CAP_MS), (75, 75_000)] {
        let (_dir, app) = fixture().await?;
        let receipt = trigger(&app, "dot_progress_diff")?;
        let id = text(&receipt, "task_id")?;
        assert_eq!(stored(&app, id)?[MARKER], 900);
        assert!(receipt.get(MARKER).is_none());
        let grant = claim(&app, id, seconds)?;
        assert_eq!(grant["lease_expires_at"], claimed_at(&grant) + expected_ms);
        assert_eq!(
            stored(&app, id)?["lease_expires_at"],
            grant["lease_expires_at"]
        );
        assert!(grant.get(MARKER).is_none());
        assert!(grant["task"].get(MARKER).is_none());
    }
    Ok(())
}

#[tokio::test]
async fn sample_progress_and_heartbeat_keep_original_cap_without_reclaiming() -> Result<()> {
    let (_dir, app) = fixture().await?;
    let receipt = trigger(&app, "dot_progress_diff")?;
    let id = text(&receipt, "task_id")?;
    let grant = claim(&app, id, 600)?;
    shift_lease_back(&app, id, 300_000)?;
    let before = stored(&app, id)?;
    let ceiling = before["claimed_at"].as_u64().unwrap() + CAP_MS;
    assert_eq!(
        claim(&app, id, LONG_SEC).unwrap_err().to_string(),
        "ALREADY_CLAIMED"
    );
    assert_eq!(stored(&app, id)?, before);

    let progress = remote(
        &app,
        "report_progress",
        json!({"task_id":id,"lease_token":grant["lease_token"],"lease_seconds":LONG_SEC,
            "summary":"PROBE_READY","percent":5}),
    )?;
    assert_eq!(progress["lease_expires_at"], ceiling);
    for seconds in [60, LONG_SEC] {
        let heartbeat = remote(
            &app,
            "heartbeat_task",
            json!({"task_id":id,"lease_token":grant["lease_token"],"lease_seconds":seconds}),
        )?;
        let current = stored(&app, id)?;
        let expected = if seconds == LONG_SEC {
            ceiling
        } else {
            current["last_heartbeat_at"].as_u64().unwrap() + seconds * 1_000
        };
        assert_eq!(heartbeat["lease_expires_at"], expected);
        assert_eq!(current["lease_expires_at"], expected);
    }

    app.write(|tx| {
        let mut task = tx.require(&format!("task:{id}"))?;
        task["lease_expires_at"] = json!(ceiling + 120_000);
        tx.save_task(&task)
    })?;
    let implicit = remote(
        &app,
        "heartbeat_task",
        json!({"task_id":id,"lease_token":grant["lease_token"]}),
    )?;
    assert_eq!(implicit["lease_expires_at"], ceiling);
    let after = stored(&app, id)?;
    assert_eq!(after["lease_expires_at"], ceiling);
    assert_eq!(after["claimed_at"], before["claimed_at"]);
    assert_eq!(after["lease_generation"], grant["lease_generation"]);
    Ok(())
}

#[tokio::test]
async fn expired_first_sample_releases_even_without_a_staged_second_leg() -> Result<()> {
    let (_dir, app) = fixture().await?;
    let receipt = trigger(&app, "dot_result_long")?;
    let first = text(&receipt, "task_id")?;
    let group = text(&receipt, "sample_group_id")?;
    claim(&app, first, LONG_SEC)?;
    app.write(|tx| tx.del(&format!("speed:next:{group}")))?;
    shift_lease_back(&app, first, CAP_MS + 1_000)?;
    lifecycle::maintain(&app)?;
    assert_eq!(stored(&app, first)?["internal_phase"], "expired");
    app.read(|tx| {
        assert!(tx.active_tasks()?.is_empty());
        assert_eq!(tx.scan("task:")?.len(), 1);
        assert_eq!(tx.scan("sample:")?.len(), 1);
        assert!(tx.get("speed:retryable")?.is_none());
        Ok(())
    })
}

#[tokio::test]
async fn second_sample_has_its_own_cap_and_expiry_releases_without_resampling() -> Result<()> {
    let (_dir, app) = fixture().await?;
    let receipt = trigger(&app, "dot_result_long")?;
    let first = text(&receipt, "task_id")?;
    let group = text(&receipt, "sample_group_id")?;
    let pending = app.read(|tx| tx.require(&format!("speed:next:{group}")))?;
    let second = text(&pending, "id")?;
    assert_eq!(stored(&app, first)?[MARKER], 900);
    assert_eq!(pending[MARKER], 900);
    assert!(pending["claimed_at"].is_null());
    let first_grant = claim(&app, first, LONG_SEC)?;
    assert_eq!(
        first_grant["lease_expires_at"],
        claimed_at(&first_grant) + CAP_MS
    );
    shift_lease_back(&app, first, 300_000)?;
    finish_first_with_measured_short_result(&app, first)?;

    assert_eq!(stored(&app, second)?[MARKER], 900);
    let second_grant = claim(&app, second, LONG_SEC)?;
    let second_deadline = claimed_at(&second_grant) + CAP_MS;
    assert_eq!(second_grant["lease_expires_at"], second_deadline);
    assert!(second_deadline > stored(&app, first)?["lease_expires_at"].as_u64().unwrap());
    assert_eq!(
        local::pool_status(&app)?["providers"]["dot"]["held_units"],
        1
    );
    shift_lease_back(&app, second, CAP_MS + 1_000)?;
    lifecycle::maintain(&app)?;
    lifecycle::maintain(&app)?;

    assert_eq!(
        local::pool_status(&app)?["providers"]["dot"]["hard_free"],
        1
    );
    assert_eq!(stored(&app, second)?["internal_phase"], "expired");
    app.read(|tx| {
        assert!(tx.active_tasks()?.is_empty());
        assert_eq!(tx.scan("task:")?.len(), 2);
        assert_eq!(tx.scan("sample:")?.len(), 2);
        assert!(tx.scan("speed:next:")?.is_empty());
        assert!(tx.get(&format!("speed:first:{group}"))?.is_none());
        assert!(tx.get("speed:dot-load")?.is_none());
        assert!(tx.get("speed:retryable")?.is_none());
        let sample = text(&pending, "sample_id")?;
        let record = tx.require(&format!("sample:{sample}"))?;
        assert_eq!(record["terminal_reason"], "expired");
        assert_eq!(record["group_final"], true);
        assert_eq!(record["released"], true);
        assert_eq!(record["retry_eligible"], false);
        assert!(record["marginal_tps"].is_null());
        assert!(record.get(MARKER).is_none());
        Ok(())
    })?;
    assert_clean(&app)
}

#[tokio::test]
async fn unmarked_in_flight_pair_keeps_legacy_lease_for_both_legs() -> Result<()> {
    let (_dir, app) = fixture().await?;
    let receipt = trigger(&app, "dot_result_long")?;
    let first = text(&receipt, "task_id")?;
    let group = text(&receipt, "sample_group_id")?;
    let second = app.write(|tx| {
        let task_key = format!("task:{first}");
        let next_key = format!("speed:next:{group}");
        let mut first = tx.require(&task_key)?;
        let mut next = tx.require(&next_key)?;
        first.as_object_mut().unwrap().remove(MARKER);
        next.as_object_mut().unwrap().remove(MARKER);
        tx.save_task(&first)?;
        tx.put(&next_key, &next)?;
        Ok(text(&next, "id")?.to_owned())
    })?;
    let first_grant = claim(&app, first, LONG_SEC)?;
    assert_eq!(
        first_grant["lease_expires_at"],
        claimed_at(&first_grant) + LONG_SEC * 1_000
    );
    finish_first_with_measured_short_result(&app, first)?;
    assert!(stored(&app, &second)?.get(MARKER).is_none());
    let grant = claim(&app, &second, LONG_SEC)?;
    assert_eq!(
        grant["lease_expires_at"],
        claimed_at(&grant) + LONG_SEC * 1_000
    );
    let heartbeat = remote(
        &app,
        "heartbeat_task",
        json!({"task_id":second,"lease_token":grant["lease_token"]}),
    )?;
    assert_eq!(heartbeat["lease_expires_at"], grant["lease_expires_at"]);
    Ok(())
}

#[tokio::test]
async fn ordinary_dot_task_keeps_its_long_claim_and_renewal() -> Result<()> {
    let (_dir, app) = fixture().await?;
    let ordinary = local::call(
        &app,
        "swarm_spawn",
        &json!({"provider":"dot","model":MODEL,"name":"speed_sample","prompt":"foreground"}),
    )
    .await?;
    let id = text(&ordinary, "task_id")?;
    assert!(stored(&app, id)?.get(MARKER).is_none());
    let grant = claim(&app, id, LONG_SEC)?;
    assert_eq!(
        grant["lease_expires_at"],
        claimed_at(&grant) + LONG_SEC * 1_000
    );
    let progress = remote(
        &app,
        "report_progress",
        json!({"task_id":id,"lease_token":grant["lease_token"],"lease_seconds":1_800,
            "summary":"still working","percent":25}),
    )?;
    let current = stored(&app, id)?;
    assert!(current.get(MARKER).is_none());
    assert_eq!(
        progress["lease_expires_at"],
        current["last_heartbeat_at"].as_u64().unwrap() + 1_800_000
    );
    Ok(())
}
