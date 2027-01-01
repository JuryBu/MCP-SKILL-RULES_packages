use super::*;
use crate::events::{
    save_subscription,
    tests::{CALLBACK, QUEUE, account},
};
use std::sync::Arc;

const SLOT: &str = "dot-a";
const OTHER_SLOT: &str = "dot-b";
const SUB: &str = "followup-sub";
const GENERATION: &str = "original";

fn subscribe_fixture(tx: &mut Tx<'_>, generation: &str, expires_at: u64) -> Result<()> {
    save_subscription(
        tx,
        &Subscription {
            id: SUB.into(),
            tenant: TENANT.into(),
            principal_id: SLOT.into(),
            provider: "dot".into(),
            queue: QUEUE.into(),
            kind: EventKind::Available,
            url: CALLBACK.into(),
            generation: generation.into(),
            active: true,
            expires_at,
            verified_at: now(),
            sealed_key: String::new(),
            previous_key: None,
        },
    )
}

fn queued(task_id: &str, slot: &str) -> Value {
    json!({
        "id": task_id,
        "slot_id": slot,
        "provider": "dot",
        "queue": QUEUE,
        "internal_phase": "queued",
        "revision": 1,
        "message_seq": 0,
        "created_at": now(),
        "manifest": [],
        "inbox_manifest": []
    })
}

fn seed(app: &App, followers: &[&str]) -> Result<u64> {
    account(app, SLOT)?;
    account(app, OTHER_SLOT)?;
    app.write(|tx| {
        subscribe_fixture(tx, GENERATION, now() + 86_400_000)?;
        tx.save_task(&queued("original", SLOT))?;
        for task_id in followers {
            tx.save_task(&queued(task_id, SLOT))?;
        }
        tx.save_task(&queued("foreign", OTHER_SLOT))
    })?;
    Ok(now() + 1_000)
}

fn current(app: &App) -> Result<Delivery> {
    app.read(|tx| {
        let bell = load_queue_bell(tx, SUB)?.context("queue bell")?;
        representative(tx, &bell)?.context("representative")
    })
}

fn reserve_current(app: &App, stamp: u64) -> Result<(Delivery, String)> {
    let delivery = current(app)?;
    app.write(|tx| {
        reserve(tx, &app.config, &delivery.id, delivery.due_at, stamp)?.context("reservation")
    })
}

fn count(app: &App) -> Result<usize> {
    app.read(|tx| Ok(tx.scan("event_outbox:")?.len()))
}

fn pump_at(app: &App, stamp: u64, expected_due: bool) -> Result<()> {
    assert_eq!(app.read(|tx| has_followup_due(tx, stamp))?, expected_due);
    app.write(|tx| pump_queue_followup(tx, stamp))
}

fn leave_queue(app: &App, task_id: &str, exit: &str) -> Result<()> {
    app.write(|tx| {
        let key = format!("task:{task_id}");
        if exit == "deleted" {
            tx.del(&format!("active:{task_id}"))?;
            return tx.del(&key);
        }
        let mut task = tx.require(&key)?;
        match exit {
            "slot" => task["slot_id"] = json!(OTHER_SLOT),
            "queue" => task["queue"] = json!("other-queue"),
            phase => task["internal_phase"] = json!(phase),
        }
        task["revision"] = json!(2);
        tx.save_task(&task)
    })
}

fn forget_followup(app: &App) -> Result<()> {
    app.write(|tx| {
        let mut bell = load_queue_bell(tx, SUB)?.context("queue bell")?;
        bell.needs_followup = false;
        bell.sent_version = bell.eligible_version;
        save_queue_bell(tx, &bell)
    })
}

#[test]
fn delivered_representative_leaves_then_followers_get_their_own_bells() -> Result<()> {
    for exit in [
        "cancelled",
        "slot",
        "queue",
        "expired",
        "deleted",
        "claimed_by_model",
    ] {
        let (_directory, app) = crate::test_app()?;
        let sent_at = seed(&app, &["first", "second"])?;
        let (original, _) = reserve_current(&app, sent_at)?;
        app.write(|tx| settle(tx, &original, Attempt::Http(200), sent_at))?;
        leave_queue(&app, "original", exit)?;
        let due_at = sent_at + COALESCE_GRACE_MS;
        pump_at(&app, due_at - 1, false)?;
        assert_eq!(count(&app)?, 1, "{exit}");
        pump_at(&app, due_at, true)?;
        assert_eq!(current(&app)?.task_id, "first", "{exit}");
        app.read(|tx| {
            let second = tx.require("task:second")?;
            assert_eq!(
                waiting_for_bell(tx, &second, due_at, COALESCE_GRACE_MS, 270_000)?,
                BellWaitState::InFlightGrace
            );
            assert!(tx.require("task:foreign")?["dot_bell_batch_id"].is_null());
            Ok(())
        })?;
        pump_at(&app, due_at + 1, false)?;
        let (first, _) = reserve_current(&app, due_at + 1)?;
        app.write(|tx| settle(tx, &first, Attempt::Http(200), due_at + 1))?;
        leave_queue(&app, "first", "cancelled")?;
        pump_at(&app, due_at + COALESCE_GRACE_MS + 1, true)?;
        assert_eq!(current(&app)?.task_id, "second", "{exit}");
        assert_eq!(count(&app)?, 3, "{exit}");
    }
    Ok(())
}

#[test]
fn still_queued_representative_needs_a_same_slot_poll_after_delivery() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let sent_at = seed(&app, &["first"])?;
    let (original, _) = reserve_current(&app, sent_at)?;
    app.write(|tx| settle(tx, &original, Attempt::Http(200), sent_at))?;
    let due_at = sent_at + COALESCE_GRACE_MS;
    app.dot_polls.record_poll(OTHER_SLOT, sent_at + 1);
    app.dot_polls.record_poll(SLOT, sent_at);
    pump_at(&app, due_at, false)?;
    app.dot_polls.record_poll(SLOT, sent_at + 1);
    pump_at(&app, due_at - 1, false)?;
    pump_at(&app, due_at, true)?;
    assert_eq!(current(&app)?.task_id, "first");
    Ok(())
}

#[test]
fn a_revision_change_is_not_a_departure_after_delivery() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let sent_at = seed(&app, &["first"])?;
    let (original, _) = reserve_current(&app, sent_at)?;
    app.write(|tx| settle(tx, &original, Attempt::Http(200), sent_at))?;
    app.write(|tx| {
        let mut task = tx.require("task:original")?;
        task["revision"] = json!(2);
        tx.save_task(&task)
    })?;
    pump_at(&app, sent_at + 2 * COALESCE_GRACE_MS, false)?;
    assert_eq!(count(&app)?, 1);
    Ok(())
}

#[test]
fn a_missing_delivery_row_does_not_erase_a_known_bell() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let sent_at = seed(&app, &["first"])?;
    let (original, _) = reserve_current(&app, sent_at)?;
    app.write(|tx| {
        settle(tx, &original, Attempt::Http(200), sent_at)?;
        tx.del(&delivery_key(&original.id))
    })?;
    let due_at = sent_at + COALESCE_GRACE_MS;
    pump_at(&app, due_at, false)?;
    assert_eq!(count(&app)?, 0);
    leave_queue(&app, "original", "cancelled")?;
    pump_at(&app, due_at, true)?;
    assert_eq!(current(&app)?.task_id, "first");
    assert_eq!(count(&app)?, 1);
    Ok(())
}

#[test]
fn direct_enqueue_does_not_clear_followers_of_the_previous_bell() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let sent_at = seed(&app, &["first", "second"])?;
    let (original, _) = reserve_current(&app, sent_at)?;
    app.write(|tx| settle(tx, &original, Attempt::Http(200), sent_at))?;
    let due_at = sent_at + COALESCE_GRACE_MS;
    app.write(|tx| {
        let mut new_task = queued("direct", SLOT);
        new_task["defer_notify"] = json!(true);
        tx.save_task(&new_task)?;
        let mut new_task = tx.require("task:direct")?;
        new_task["defer_notify"] = json!(false);
        tx.put("task:direct", &new_task)?;
        enqueue_to(tx, &new_task, "task.available", Some(SUB), due_at)?;
        assert!(
            load_queue_bell(tx, SUB)?
                .context("queue bell")?
                .needs_followup
        );
        Ok(())
    })?;
    let (direct, _) = reserve_current(&app, due_at)?;
    assert_eq!(direct.task_id, "direct");
    app.write(|tx| settle(tx, &direct, Attempt::Http(200), due_at))?;
    leave_queue(&app, "direct", "cancelled")?;
    pump_at(&app, due_at + COALESCE_GRACE_MS, true)?;
    assert_eq!(current(&app)?.task_id, "first");
    Ok(())
}

#[test]
fn a_stale_pending_bell_does_not_wait_for_its_budget_due_time() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let stamp = seed(&app, &["first"])?;
    let mut original = current(&app)?;
    app.write(|tx| {
        let last_action = original.next_action();
        original.due_at = stamp + 3_600_000;
        original.last_reason = Some("local_budget_deferred".into());
        save(tx, &original, last_action)
    })?;
    leave_queue(&app, "original", "slot")?;
    pump_at(&app, stamp, true)?;
    assert_eq!(current(&app)?.task_id, "first");
    app.read(|tx| {
        let stale = load(tx, &original.id)?.context("original bell")?;
        assert!(stale.state == State::Dead);
        assert!(tx.get(&due_key(original.due_at, &original.id))?.is_none());
        Ok(())
    })?;
    Ok(())
}

#[test]
fn reserve_rejection_and_cancelled_settlement_recover_a_lost_followup_flag() -> Result<()> {
    for was_sending in [false, true] {
        let (_directory, app) = crate::test_app()?;
        let stamp = seed(&app, &["first"])?;
        let original = current(&app)?;
        let reserved = was_sending
            .then(|| reserve_current(&app, stamp))
            .transpose()?;
        forget_followup(&app)?;
        leave_queue(&app, "original", "cancelled")?;
        assert!(!app.read(|tx| has_followup_due(tx, stamp + 1))?);
        app.write(|tx| {
            if let Some((reserved, _)) = reserved {
                settle(tx, &reserved, Attempt::Cancelled, stamp + 1)?;
            } else {
                assert!(
                    reserve(tx, &app.config, &original.id, original.due_at, stamp + 1)?.is_none()
                );
            }
            Ok(())
        })?;
        pump_at(&app, stamp + 1, true)?;
        assert_eq!(current(&app)?.task_id, "first");
        pump_at(&app, stamp + 2, false)?;
        assert_eq!(count(&app)?, 2);
    }
    Ok(())
}

#[test]
fn late_receipts_cannot_steal_or_restart_a_rotated_sending_bell() -> Result<()> {
    for status in [200, 503] {
        let (_directory, app) = crate::test_app()?;
        let stamp = seed(&app, &["first", "second"])?;
        let (original, url) = reserve_current(&app, stamp)?;
        leave_queue(&app, "original", "claimed_by_model")?;
        if status == 200 {
            pump_at(&app, stamp + 1, true)?;
        } else {
            app.write(|tx| {
                let first = tx.require("task:first")?;
                enqueue_to(tx, &first, "task.available", Some(SUB), stamp + 1)
            })?;
        }
        assert!(prepare(&app, &original, &url)?.is_none());
        let fresh = current(&app)?;
        app.write(|tx| settle(tx, &original, Attempt::Http(status), stamp + 2))?;
        app.read(|tx| {
            let bell = load_queue_bell(tx, SUB)?.context("queue bell")?;
            let old = load(tx, &original.id)?.context("original delivery")?;
            assert!(bell.represents(&fresh));
            assert!(bell.delivered_at.is_none() && bell.needs_followup);
            assert!(tx.require("task:first")?["dot_bell_batch_id"].is_null());
            assert!(tx.require("task:second")?["dot_bell_batch_id"].is_null());
            assert!(old.next_action().is_none());
            let expected = if status == 200 {
                State::Delivered
            } else {
                State::Dead
            };
            assert!(old.state == expected);
            Ok(())
        })?;
        pump_at(&app, stamp + 3, false)?;
        assert_eq!(count(&app)?, 2);
    }
    Ok(())
}

#[test]
fn no_remaining_follower_consumes_the_flag_without_another_bell() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let stamp = seed(&app, &["first"])?;
    let (original, _) = reserve_current(&app, stamp)?;
    leave_queue(&app, "first", "cancelled")?;
    leave_queue(&app, "original", "cancelled")?;
    pump_at(&app, stamp + 1, true)?;
    app.write(|tx| settle(tx, &original, Attempt::Http(200), stamp + 2))?;
    pump_at(&app, stamp + COALESCE_GRACE_MS, false)?;
    assert_eq!(count(&app)?, 1);
    assert!(app.read(|tx| tx.scan(DUE_PREFIX))?.is_empty());
    Ok(())
}

#[test]
fn terminal_http_failures_do_not_mint_more_deliveries_for_the_same_tasks() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut stamp = seed(&app, &["first"])?;
    let original_id = current(&app)?.id;
    for attempt_number in 1..=MAX_ATTEMPTS {
        let pending = current(&app)?;
        stamp = stamp.max(pending.due_at);
        let (reserved, _) = reserve_current(&app, stamp)?;
        assert_eq!(reserved.id, original_id);
        assert_eq!(reserved.attempts, attempt_number);
        app.write(|tx| settle(tx, &reserved, Attempt::Http(500), stamp))?;
        if attempt_number < MAX_ATTEMPTS {
            pump_at(&app, stamp, false)?;
        }
    }
    pump_at(&app, stamp, true)?;
    let (first, _) = reserve_current(&app, stamp)?;
    assert_eq!(first.task_id, "first");
    app.write(|tx| settle(tx, &first, Attempt::Http(403), stamp))?;
    pump_at(&app, stamp + 1, false)?;
    pump_at(&app, stamp + 2 * COALESCE_GRACE_MS, false)?;
    assert_eq!(count(&app)?, 2);
    assert!(app.read(|tx| tx.scan(DUE_PREFIX))?.is_empty());
    Ok(())
}

#[test]
fn a_replacement_bell_still_uses_the_queued_budget() -> Result<()> {
    let (_directory, mut app) = crate::test_app()?;
    Arc::make_mut(&mut app.config)["dot_event_hourly_budget"] = json!(1);
    let sent_at = seed(&app, &["first", "second"])?;
    let (original, _) = reserve_current(&app, sent_at)?;
    app.write(|tx| settle(tx, &original, Attempt::Http(200), sent_at))?;
    leave_queue(&app, "original", "cancelled")?;
    let due_at = sent_at + COALESCE_GRACE_MS;
    pump_at(&app, due_at, true)?;
    let first = current(&app)?;
    assert_eq!(first.task_id, "first");
    app.write(|tx| {
        assert!(reserve(tx, &app.config, &first.id, first.due_at, due_at)?.is_none());
        Ok(())
    })?;
    let deferred = current(&app)?;
    assert_eq!(deferred.id, first.id);
    assert_eq!(deferred.attempts, 0);
    assert!(deferred.due_at > due_at);
    assert_eq!(
        deferred.last_reason.as_deref(),
        Some("local_budget_deferred")
    );
    pump_at(&app, due_at + 1, false)?;
    assert_eq!(count(&app)?, 2);
    Ok(())
}

#[test]
fn an_expired_subscription_never_receives_a_followup() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let stamp = seed(&app, &["first"])?;
    let (original, _) = reserve_current(&app, stamp)?;
    app.write(|tx| subscribe_fixture(tx, GENERATION, stamp + 1))?;
    leave_queue(&app, "original", "cancelled")?;
    app.write(|tx| settle(tx, &original, Attempt::Cancelled, stamp + 1))?;
    pump_at(&app, stamp + 1, false)?;
    pump_at(&app, stamp + 2, false)?;
    assert_eq!(count(&app)?, 1);
    Ok(())
}

#[test]
fn an_old_generation_receipt_cannot_satisfy_or_deactivate_the_new_generation() -> Result<()> {
    for status in [200, 410] {
        let (_directory, app) = crate::test_app()?;
        let stamp = seed(&app, &["first"])?;
        let (original, _) = reserve_current(&app, stamp)?;
        app.write(|tx| {
            subscribe_fixture(tx, "new-generation", stamp + 86_400_000)?;
            let first = tx.require("task:first")?;
            enqueue_to(tx, &first, "task.available", Some(SUB), stamp + 1)?;
            settle(tx, &original, Attempt::Http(status), stamp + 2)
        })?;
        assert_eq!(current(&app)?.generation, "new-generation");
        app.read(|tx| {
            let sub = read_subscription(tx, SUB)?.context("new subscription")?;
            let bell = load_queue_bell(tx, SUB)?.context("queue bell")?;
            assert!(sub.active);
            assert!(bell.delivered_at.is_none() && !bell.needs_followup);
            assert!(tx.require("task:first")?["dot_bell_batch_id"].is_null());
            Ok(())
        })?;
        pump_at(&app, stamp + COALESCE_GRACE_MS, false)?;
        assert_eq!(count(&app)?, 2);
    }
    Ok(())
}
