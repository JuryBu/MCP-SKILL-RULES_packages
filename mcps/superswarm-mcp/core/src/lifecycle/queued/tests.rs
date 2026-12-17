use super::{AUTO_COOLDOWN_REASON, reset_unclaimed};
use crate::ledger::ASSIGNMENT_COUNTER;
use crate::lifecycle::{call_with_clock, maintain_with_clock};
use crate::{App, local, now, phase, text};
use anyhow::Result;
use serde_json::{Value, json};

const START: u64 = 10_000_000;
const SLOT: &str = "queue-test";
const TIMEOUT: u64 = 900_000;

fn seed_account(app: &App, assigned: Option<u64>) -> Result<()> {
    app.write(|tx| {
        tx.put(
            &format!("acct:{SLOT}"),
            &json!({"principal_id":SLOT,"provider":"dot","queue":"queue","enabled":true,
                "models":["test-model"],"scopes":["work","read"],"soft_cap":4,"hard_cap":4,
                "last_assigned_seq":assigned}),
        )
    })
}

fn change_account(app: &App, update: impl FnOnce(&mut Value)) -> Result<()> {
    let key = format!("acct:{SLOT}");
    app.write(|tx| {
        let mut account = tx.require(&key)?;
        update(&mut account);
        tx.put(&key, &account)
    })
}

fn account(app: &App) -> Result<Value> {
    app.read(|tx| tx.require(&format!("acct:{SLOT}")))
}

fn seed_task(
    app: &App,
    id: &str,
    slot: &str,
    created: u64,
    ready: Option<u64>,
    assigned: Option<u64>,
) -> Result<()> {
    app.write(|tx| {
        tx.save_task(
            &json!({"id":id,"slot_id":slot,"queue":"queue","provider":"dot",
            "internal_phase":"queued","created_at":created,"available_at":ready,
            "defer_notify":ready.is_some(),"assigned_seq":assigned,"revision":1,
            "manifest":[],"inbox_manifest":[],"message_seq":0}),
        )
    })
}

fn task(app: &App, id: &str) -> Result<Value> {
    app.read(|tx| tx.require(&format!("task:{id}")))
}

fn tick(app: &App, epoch: u64) -> Result<()> {
    maintain_with_clock(app, || epoch)
}

fn worker(app: &App, name: &str, args: &Value, epoch: u64) -> Result<Value> {
    call_with_clock(app, &json!({"principal_id":SLOT}), name, args, 0, || epoch)
}

fn claim(app: &App, id: &str, epoch: u64, lease_seconds: u64) -> Result<Value> {
    worker(
        app,
        "claim_task",
        &json!({"task_id":id,"lease_seconds":lease_seconds}),
        epoch,
    )
}

fn retry(app: &App, id: &str, grant: &Value, epoch: u64, delay: u64) -> Result<Value> {
    worker(
        app,
        "release_task",
        &json!({"task_id":id,"lease_token":grant["lease_token"],"retry":true,
            "error":{"code":"TEST_RETRY"},"delay_seconds":delay}),
        epoch,
    )
}

#[test]
fn queued_boundaries_and_running_reminder_use_distinct_revisions_and_counters() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    seed_account(&app, Some(1))?;
    seed_task(&app, "single", SLOT, START, None, Some(1))?;

    tick(&app, START + 89_999)?;
    assert_eq!(task(&app, "single")?["revision"], 1);
    tick(&app, START + 90_000)?;
    let first = task(&app, "single")?;
    assert_eq!(first["claim_reminders"], 1);
    assert_eq!(first["last_claim_reminder_at"], START + 90_000);
    assert_eq!(first["revision"], 2);
    tick(&app, START + 239_999)?;
    assert_eq!(task(&app, "single")?, first);

    let claimed_at = START + 240_000;
    tick(&app, claimed_at)?;
    let second = task(&app, "single")?;
    assert_eq!(second["claim_reminders"], 2);
    assert_eq!(second["revision"], 3);
    claim(&app, "single", claimed_at, 360)?;
    let claimed = task(&app, "single")?;
    assert_eq!(claimed["revision"], 4);
    assert_eq!(claimed["reminders"], 0);

    tick(&app, claimed_at + 250_000)?;
    assert_eq!(task(&app, "single")?, claimed);
    tick(&app, claimed_at + 301_000)?;
    let warned = task(&app, "single")?;
    assert_eq!(phase(&warned), "claimed_by_model");
    assert_eq!(warned["revision"], 5);
    assert_eq!(warned["reminders"], 1);
    assert_eq!(warned["claim_reminders"], 2);
    assert_eq!(warned["last_claim_reminder_at"], claimed_at);
    Ok(())
}

#[test]
fn late_tick_combines_tiers_across_reopen_and_never_bells_expired_task() -> Result<()> {
    let (directory, app) = crate::test_app()?;
    seed_account(&app, Some(2))?;
    seed_task(&app, "late", SLOT, START, None, Some(1))?;
    let config = app.config.as_ref().clone();
    drop(app);
    let app = App::open(directory.path(), config)?;

    tick(&app, START + 240_001)?;
    let rung = task(&app, "late")?;
    assert_eq!(rung["claim_reminders"], 2);
    assert_eq!(rung["revision"], 2);
    tick(&app, START + 240_002)?;
    assert_eq!(task(&app, "late")?, rung);

    seed_task(&app, "missed", SLOT, START, Some(START + 1), Some(2))?;
    tick(&app, START + TIMEOUT + 1)?;
    let missed = task(&app, "missed")?;
    assert_eq!(missed["error"]["code"], "DOT_UNCLAIMED");
    assert_eq!(missed["revision"], 2);
    assert!(missed["last_claim_reminder_at"].is_null());
    assert_eq!(missed["defer_notify"], true);
    Ok(())
}

#[test]
fn retry_has_fresh_bells_and_counts_without_moving_assignment_sequence() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    seed_account(&app, Some(7))?;
    seed_task(&app, "redo", SLOT, START, None, Some(3))?;
    tick(&app, START + 240_000)?;
    let picked = claim(&app, "redo", START + 241_000, 360)?;
    let released = START + 242_000;
    let ready = released + 60_000;
    retry(&app, "redo", &picked, released, 60)?;
    let queued = task(&app, "redo")?;
    assert_eq!(queued["assigned_seq"], 3);
    assert_eq!(queued["retry_unclaimed_generation"], 1);
    assert_eq!(queued["claim_reminders"], 0);
    assert!(queued["last_claim_reminder_at"].is_null());
    assert!(retry(&app, "redo", &picked, released + 1, 60).is_err());
    assert!(claim(&app, "redo", ready - 1, 360).is_err());
    tick(&app, ready - 1)?;
    assert_eq!(task(&app, "redo")?, queued);

    let revision = queued["revision"].as_u64().unwrap();
    tick(&app, ready + 90_000)?;
    let opened_and_rung = task(&app, "redo")?;
    assert_eq!(opened_and_rung["available_at"], ready);
    assert_eq!(opened_and_rung["defer_notify"], false);
    assert_eq!(opened_and_rung["claim_reminders"], 1);
    assert_eq!(opened_and_rung["revision"], revision + 1);
    tick(&app, ready + 90_001)?;
    assert_eq!(task(&app, "redo")?, opened_and_rung);
    tick(&app, ready + 240_000)?;
    assert_eq!(task(&app, "redo")?["claim_reminders"], 2);

    tick(&app, ready + TIMEOUT)?;
    assert_eq!(task(&app, "redo")?["error"]["code"], "DOT_UNCLAIMED");
    let account = account(&app)?;
    assert_eq!(account["consecutive_unclaimed"], 1);
    assert_eq!(account["unclaimed_reset_seq"], 7);
    assert_eq!(account["last_assigned_seq"], 7);
    Ok(())
}

#[test]
fn real_reclaim_resets_but_replays_and_older_attempts_cannot_touch_the_streak() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    seed_account(&app, Some(8))?;
    change_account(&app, |account| account["consecutive_unclaimed"] = json!(1))?;
    seed_task(&app, "redo", SLOT, START, None, Some(2))?;
    seed_task(&app, "older", SLOT, START, None, Some(3))?;
    seed_task(&app, "cutoff", SLOT, START, None, Some(4))?;

    let epoch = START + 1;
    let initial = claim(&app, "redo", epoch, 360)?;
    let initial_reset = account(&app)?;
    assert_eq!(initial_reset["consecutive_unclaimed"], 0);
    assert_eq!(initial_reset["unclaimed_reset_seq"], 8);
    assert_eq!(initial_reset["unclaimed_reset_at"], epoch);
    let recovered = claim(&app, "redo", epoch, 360)?;
    assert_eq!(recovered["recovered"], true);
    assert_eq!(recovered["lease_generation"], 2);
    assert_ne!(initial["lease_token"], recovered["lease_token"]);
    assert!(retry(&app, "redo", &initial, epoch, 0).is_err());
    assert_eq!(account(&app)?, initial_reset);

    retry(&app, "redo", &recovered, epoch, 0)?;
    let renewed = claim(&app, "redo", epoch, 360)?;
    assert_eq!(renewed["lease_generation"], 3);
    assert_eq!(account(&app)?["unclaimed_reset_generation"], 2);
    retry(&app, "redo", &renewed, epoch, 0)?;
    claim(&app, "cutoff", epoch, 360)?;
    assert_eq!(account(&app)?["unclaimed_reset_at"], epoch);
    assert_eq!(account(&app)?["unclaimed_reset_generation"], 3);

    tick(&app, epoch + TIMEOUT)?;
    for id in ["redo", "older"] {
        assert_eq!(task(&app, id)?["error"]["code"], "DOT_UNCLAIMED");
    }
    assert_eq!(account(&app)?["consecutive_unclaimed"], 0);
    assert!(account(&app)?["cooldown_until"].is_null());

    change_account(&app, |account| account["last_assigned_seq"] = json!(9))?;
    seed_task(&app, "newer", SLOT, epoch, None, Some(9))?;
    tick(&app, epoch + TIMEOUT + 1)?;
    assert_eq!(account(&app)?["consecutive_unclaimed"], 1);
    Ok(())
}

#[test]
fn gemini_claim_does_not_touch_dot_unclaimed_bookkeeping() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    seed_account(&app, Some(1))?;
    change_account(&app, |account| account["provider"] = json!("gemini_web"))?;
    app.write(|tx| {
        tx.save_task(&json!({"id":"gemini","slot_id":SLOT,"queue":"queue",
            "provider":"gemini_web","internal_phase":"send_permitted_unclaimed",
            "created_at":START,"revision":1,"lease_generation":1,"claim_token_hint":"hint"}))
    })?;
    let before = account(&app)?;
    worker(
        &app,
        "claim_task",
        &json!({"task_id":"gemini","claim_token_hint":"hint"}),
        START,
    )?;
    assert_eq!(phase(&task(&app, "gemini")?), "claimed_by_model");
    assert_eq!(account(&app)?, before);
    Ok(())
}

#[tokio::test]
async fn old_delayed_retries_get_bells_but_cannot_recool_the_recovered_slot() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let made = now() - 2 * TIMEOUT - 10;
    let first_expiry = made + TIMEOUT;
    let open = first_expiry + 1;
    seed_account(&app, Some(2))?;
    seed_task(&app, "retry_c", SLOT, made, None, Some(1))?;
    seed_task(&app, "retry_d", SLOT, made, None, Some(2))?;
    let picked_c = claim(&app, "retry_c", made, 1_800)?;
    let picked_d = claim(&app, "retry_d", made, 1_800)?;
    retry(&app, "retry_c", &picked_c, open - 10_000, 10)?;
    retry(&app, "retry_d", &picked_d, open - 10_000, 10)?;
    let generation = account(&app)?["unclaimed_reset_generation"].clone();

    change_account(&app, |account| account["last_assigned_seq"] = json!(4))?;
    app.write(|tx| tx.put(ASSIGNMENT_COUNTER, &json!(4)))?;
    seed_task(&app, "expire_a", SLOT, made, None, Some(3))?;
    seed_task(&app, "expire_b", SLOT, made, None, Some(4))?;
    tick(&app, first_expiry)?;
    let cooled = account(&app)?;
    assert_eq!(cooled["cooldown_until"], first_expiry + TIMEOUT);
    assert_eq!(cooled["cooldown_reason"], AUTO_COOLDOWN_REASON);
    assert_eq!(cooled["unclaimed_reset_seq"], 4);
    assert_eq!(cooled["consecutive_unclaimed"], 0);
    assert_eq!(task(&app, "retry_c")?["defer_notify"], true);

    tick(&app, open)?;
    tick(&app, open + 89_999)?;
    for id in ["retry_c", "retry_d"] {
        let opened = task(&app, id)?;
        assert_eq!(opened["defer_notify"], false);
        assert_eq!(opened["retry_unclaimed_generation"], generation);
        assert_eq!(opened["claim_reminders"], 0);
    }
    tick(&app, open + 90_000)?;
    assert_eq!(task(&app, "retry_c")?["claim_reminders"], 1);
    tick(&app, open + 240_000)?;
    assert_eq!(task(&app, "retry_d")?["claim_reminders"], 2);
    tick(&app, open + TIMEOUT)?;
    for id in ["retry_c", "retry_d"] {
        assert_eq!(task(&app, id)?["error"]["code"], "DOT_UNCLAIMED");
    }
    assert_eq!(account(&app)?, cooled);
    let new_work = local::call(
        &app,
        "swarm_spawn",
        &json!({"provider":"dot","model":"test-model","prompt":"offline recovery fixture"}),
    )
    .await?;
    let next = task(&app, text(&new_work, "task_id")?)?;
    assert_eq!(next["slot_id"], SLOT);
    assert_eq!(next["assigned_seq"], 5);
    Ok(())
}

#[test]
fn four_expiries_only_cool_once_and_preserve_a_longer_existing_cutoff() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    seed_account(&app, Some(4))?;
    let previous_cutoff = START + 5 * TIMEOUT;
    change_account(&app, |account| {
        account["cooldown_until"] = json!(previous_cutoff)
    })?;
    for (offset, id) in ["one", "two", "three", "four"].into_iter().enumerate() {
        seed_task(&app, id, SLOT, START, None, Some(offset as u64 + 1))?;
    }
    tick(&app, START + TIMEOUT)?;
    let cooled = account(&app)?;
    assert_eq!(cooled["consecutive_unclaimed"], 0);
    assert_eq!(cooled["unclaimed_reset_generation"], 1);
    assert_eq!(cooled["cooldown_until"], previous_cutoff);
    assert_eq!(cooled["cooldown_reason"], AUTO_COOLDOWN_REASON);
    tick(&app, previous_cutoff + 1)?;
    assert_eq!(account(&app)?, cooled);
    Ok(())
}

#[test]
fn orphan_expiry_does_not_block_and_a_screened_legacy_task_cannot_recool() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    seed_account(&app, None)?;
    seed_task(&app, "a_orphan", "missing-account", START, None, None)?;
    seed_task(&app, "b_legacy", SLOT, START, None, None)?;
    seed_task(
        &app,
        "c_delayed_legacy",
        SLOT,
        START,
        Some(START + TIMEOUT + 1),
        None,
    )?;
    tick(&app, START + TIMEOUT)?;
    assert_eq!(phase(&task(&app, "a_orphan")?), "expired");
    assert_eq!(account(&app)?["consecutive_unclaimed"], 1);
    change_account(&app, |account| reset_unclaimed(account, START + TIMEOUT))?;
    tick(&app, START + 2 * TIMEOUT + 1)?;
    assert_eq!(phase(&task(&app, "c_delayed_legacy")?), "expired");
    assert_eq!(account(&app)?["consecutive_unclaimed"], 0);
    assert!(account(&app)?["cooldown_until"].is_null());
    Ok(())
}

#[test]
fn rate_limit_only_replaces_the_auto_cooldown_reason_when_it_extends_the_cutoff() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    seed_account(&app, Some(2))?;
    let original = START + 300_000;
    change_account(&app, |account| {
        account["cooldown_until"] = json!(original);
        account["cooldown_reason"] = json!(AUTO_COOLDOWN_REASON);
    })?;
    for (id, delay, cutoff) in [("short", 60, original), ("long", 600, START + 600_001)] {
        seed_task(&app, id, SLOT, START, None, Some(1))?;
        let grant = claim(&app, id, START, 360)?;
        worker(
            &app,
            "release_task",
            &json!({"task_id":id,"lease_token":grant["lease_token"],"retry":true,
                "error":{"code":429},"delay_seconds":delay}),
            START + 1,
        )?;
        assert_eq!(phase(&task(&app, id)?), "failed");
        assert_eq!(task(&app, id)?["cooldown_until"], cutoff);
        assert_eq!(account(&app)?["cooldown_until"], cutoff);
        if id == "short" {
            assert_eq!(account(&app)?["cooldown_reason"], AUTO_COOLDOWN_REASON);
        } else {
            assert!(account(&app)?.get("cooldown_reason").is_none());
        }
    }
    Ok(())
}
