use super::*;

fn flag_suspect(app: &App, slot: &str, at: u64) -> Result<()> {
    let key = format!("acct:{slot}");
    app.write(|tx| {
        let mut account = tx.require(&key)?;
        account["dot_suspect_at"] = json!(at);
        tx.put(&key, &account)
    })
}

#[tokio::test]
async fn suspect_same_callback_requires_verification_and_renews_at_configured_ttl() -> Result<()> {
    let (_directory, mut app) = crate::test_app()?;
    let ttl = 2 * 60 * 60 * 1000_u64;
    std::sync::Arc::make_mut(&mut app.config)["subscription_ttl_ms"] = json!(ttl);
    let principal = account(&app, "dot-a")?;
    let mut request = params(17);
    let first = subscribe(&app, &principal, &request, echo).await?;
    let id = first["id"].as_str().unwrap();
    app.write(|tx| {
        tx.save_task(&json!({
            "id":"reissue","slot_id":"dot-a","provider":"dot","queue":QUEUE,
            "revision":1,"internal_phase":"queued","message_seq":0,"created_at":now()
        }))
    })?;
    let late_gone = outbox::delayed_http_410_for_test(&app)?;
    let mut previous = app.read(|tx| read_subscription(tx, id))?.unwrap();
    assert_eq!(previous.expires_at - previous.verified_at, ttl);

    request.as_object_mut().unwrap().remove("ttlMs");
    let stamp = now();
    previous.verified_at = stamp.saturating_sub(1_000);
    let suspect_at = stamp.saturating_sub(30 * 60_000);
    let cooldown_until = stamp + 3 * ttl;
    app.write(|tx| {
        let mut stored = tx.require("acct:dot-a")?;
        stored["dot_suspect_at"] = json!(suspect_at);
        stored["cooldown_until"] = json!(cooldown_until);
        tx.put("acct:dot-a", &stored)?;
        save_subscription(tx, &previous)
    })?;
    let flagged = app.read(|tx| tx.require("acct:dot-a"))?;
    assert!(doorbell::recommended(&flagged, now()));

    let failure = subscribe(&app, &principal, &request, |_, _, _| async {
        Ok(mock_reply(
            StatusCode::OK,
            br#"{"challenge":"wrong"}"#.to_vec(),
        ))
    })
    .await
    .unwrap_err();
    assert_eq!(failure.to_string(), "challenge_failed");
    let unchanged = app.read(|tx| read_subscription(tx, id))?.unwrap();
    assert_eq!(unchanged.verified_at, previous.verified_at);
    assert_eq!(unchanged.expires_at, previous.expires_at);
    assert_eq!(unchanged.generation, previous.generation);
    assert_eq!(app.read(|tx| tx.require("acct:dot-a"))?, flagged);

    let renewed = subscribe(&app, &principal, &request, echo).await?;
    assert_eq!(renewed["id"], id);
    let verified = app.read(|tx| read_subscription(tx, id))?.unwrap();
    assert!(verified.verified_at > previous.verified_at);
    assert_eq!(verified.expires_at - verified.verified_at, ttl);
    assert_eq!(renewed["refreshBefore"], timestamp(verified.expires_at)?);
    assert_ne!(verified.generation, previous.generation);
    assert!(verified.previous_key.is_none());
    late_gone()?;
    app.read(|tx| {
        assert!(read_subscription(tx, id)?.unwrap().live(now()));
        let prefix = format!("event_once:{id}:{}:reissue:", verified.generation);
        assert_eq!(tx.scan(&prefix)?.len(), 1);
        Ok(())
    })?;
    let still_flagged = app.read(|tx| tx.require("acct:dot-a"))?;
    assert!(doorbell::recommended(&still_flagged, now()));
    assert_eq!(still_flagged["dot_suspect_at"].as_u64(), Some(suspect_at));
    assert_eq!(still_flagged["cooldown_until"], cooldown_until);

    let claimed = crate::lifecycle::call(
        &app,
        &principal,
        "claim_task",
        &json!({"task_id":"reissue"}),
        0,
    )?;
    assert_eq!(claimed["task"]["task_id"], "reissue");
    let recovered = app.read(|tx| tx.require("acct:dot-a"))?;
    assert!(!doorbell::recommended(&recovered, now()));
    assert_eq!(recovered["dot_suspect_at"].as_u64().unwrap_or_default(), 0);
    assert_eq!(recovered["cooldown_until"], cooldown_until);

    subscribe(&app, &principal, &request, |_, _, _| async {
        panic!("真实认领恢复后同址常规续订应命中验证缓存");
    })
    .await?;
    let cached = app.read(|tx| read_subscription(tx, id))?.unwrap();
    assert_eq!(cached.generation, verified.generation);
    assert_eq!(cached.verified_at, verified.verified_at);
    Ok(())
}

#[tokio::test]
async fn expired_same_suspect_callback_renewal_still_requires_new_callback_or_claim() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let request = params(17);
    let first = subscribe(&app, &principal, &request, echo).await?;
    let old_id = first["id"].as_str().unwrap().to_owned();
    let stamp = now();
    app.write(|tx| {
        let mut stored = tx.require("acct:dot-a")?;
        doorbell::mark_suspect_with_subs(
            &mut stored,
            &json!({"last_claim_reminder_at": stamp}),
            stamp,
            vec![old_id.clone()],
        );
        tx.put("acct:dot-a", &stored)?;
        let mut sub = read_subscription(tx, &old_id)?.unwrap();
        sub.expires_at = stamp.saturating_sub(1_000);
        save_subscription(tx, &sub)
    })?;

    let recreated_same = subscribe(&app, &principal, &request, echo).await?;
    assert_eq!(recreated_same["id"], old_id);
    let still_flagged = app.read(|tx| tx.require("acct:dot-a"))?;
    assert!(doorbell::recommended(&still_flagged, now()));

    let mut fresh = params(34);
    fresh["delivery"]["url"] = json!("https://fresh-trigger.example.com/events");
    let new_sub = subscribe(&app, &principal, &fresh, echo).await?;
    assert_ne!(new_sub["id"], old_id);
    // V2.2.20: new subscription unlocks immediate half-open reprobe without blindly clearing execution suspicion
    let half_open = app.read(|tx| tx.require("acct:dot-a"))?;
    assert!(doorbell::recommended(&half_open, now()));
    assert_eq!(half_open["dot_reprobe_immediate"], true);
    assert!(doorbell::reprobe_promote_ready(
        &half_open,
        None,
        now(),
        now()
    ));
    Ok(())
}

#[tokio::test]
async fn deactivated_prior_subscription_cannot_fake_recover_even_without_suspect_id_snapshot()
-> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let request = params(17);
    let first = subscribe(&app, &principal, &request, echo).await?;
    let old_id = first["id"].as_str().unwrap().to_owned();
    // 模拟 HTTP 410 / unsubscribe 停用旧订阅（删去 event_route，仅剩 inactive subscription 记录），
    // 再按升级前存量嫌疑槽形态打标 dot_suspect_at（不含 dot_suspect_sub_ids 快照）
    let suspect_at = now() + 5;
    app.write(|tx| {
        let mut sub = read_subscription(tx, &old_id)?.unwrap();
        sub.active = false;
        save_subscription(tx, &sub)?;
        let mut stored = tx.require("acct:dot-a")?;
        doorbell::mark_suspect_with_subs(
            &mut stored,
            &json!({"last_claim_reminder_at": suspect_at}),
            suspect_at,
            Vec::new(),
        );
        tx.put("acct:dot-a", &stored)
    })?;
    // 用同一旧 URL 重订必须识别历史 verified_at <= suspect_at，绝不假自愈
    let same_again = subscribe(&app, &principal, &request, echo).await?;
    assert_eq!(same_again["id"], old_id);
    let still_flagged = app.read(|tx| tx.require("acct:dot-a"))?;
    assert!(doorbell::recommended(&still_flagged, now()));
    assert_eq!(still_flagged["dot_suspect_at"].as_u64(), Some(suspect_at));
    Ok(())
}

#[tokio::test]
async fn unrelated_subscriptions_leave_recovery_pending() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let other = account(&app, "dot-b")?;
    let mut gemini = account(&app, "gemini-a")?;
    gemini["provider"] = json!("gemini_web");
    app.write(|tx| tx.put("acct:gemini-a", &gemini))?;
    let suspect_at = now();
    flag_suspect(&app, "dot-a", suspect_at)?;
    flag_suspect(&app, "gemini-a", suspect_at)?;

    let mut updated = params(17);
    updated["name"] = json!("task.updated");
    subscribe(&app, &principal, &updated, echo).await?;
    subscribe(&app, &other, &params(17), echo).await?;
    subscribe(&app, &gemini, &params(17), echo).await?;
    assert_eq!(
        app.read(|tx| tx.require("acct:gemini-a"))?["dot_suspect_at"],
        suspect_at
    );

    let mut other_queue = params(17);
    other_queue["arguments"]["queue"] = json!("other-queue");
    let mut stale = principal;
    stale["queue"] = json!("other-queue");
    let invalid = subscribe(&app, &stale, &other_queue, |_, _, _| async {
        panic!("非当前队列的订阅不得发起验证");
    })
    .await
    .unwrap_err();
    assert_eq!(invalid.to_string(), "invalid_params");
    let still_flagged = app.read(|tx| tx.require("acct:dot-a"))?;
    assert_eq!(still_flagged["dot_suspect_at"], suspect_at);
    assert!(doorbell::recommended(&still_flagged, now()));
    Ok(())
}

#[tokio::test]
async fn verification_does_not_clear_suspicion_that_arrived_during_challenge() -> Result<()> {
    for previously_flagged in [false, true] {
        let (_directory, app) = crate::test_app()?;
        let principal = account(&app, "dot-a")?;
        let first = subscribe(&app, &principal, &params(17), echo).await?;
        let id = first["id"].as_str().unwrap();
        let previous = app.read(|tx| read_subscription(tx, id))?.unwrap();
        let suspect_at = now();
        if previously_flagged {
            flag_suspect(&app, "dot-a", suspect_at.saturating_sub(1))?;
        }

        let verify_app = &app;
        let verified = subscribe(
            &app,
            &principal,
            &params(34),
            |url, headers, body| async move {
                flag_suspect(verify_app, "dot-a", suspect_at)?;
                echo(url, headers, body).await
            },
        )
        .await?;
        assert_eq!(verified["id"], id);
        let current = app.read(|tx| read_subscription(tx, id))?.unwrap();
        assert_eq!(current.generation, previous.generation);
        let still_flagged = app.read(|tx| tx.require("acct:dot-a"))?;
        assert_eq!(still_flagged["dot_suspect_at"], suspect_at);
        assert!(doorbell::recommended(&still_flagged, now()));
    }
    Ok(())
}

#[tokio::test]
async fn ordinary_claim_during_verification_does_not_expose_new_callback_to_old_gone() -> Result<()>
{
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let request = params(17);
    let first = subscribe(&app, &principal, &request, echo).await?;
    let id = first["id"].as_str().unwrap();
    let previous = app.read(|tx| read_subscription(tx, id))?.unwrap();
    app.write(|tx| {
        tx.save_task(&json!({
            "id":"during_verify","slot_id":"dot-a","provider":"dot","queue":QUEUE,
            "revision":1,"internal_phase":"queued","message_seq":0,"created_at":now(),
            "lease_generation":0,"manifest":[],"inbox_manifest":[]
        }))
    })?;
    let gone = outbox::delayed_http_410_for_test(&app)?;
    flag_suspect(&app, "dot-a", now())?;
    let verify_app = &app;
    let verifying = &principal;
    subscribe(
        &app,
        &principal,
        &request,
        |url, headers, body| async move {
            crate::lifecycle::call(
                verify_app,
                verifying,
                "claim_task",
                &json!({"task_id":"during_verify"}),
                0,
            )?;
            assert!(!doorbell::recommended(
                &verify_app.read(|tx| tx.require("acct:dot-a"))?,
                now()
            ));
            echo(url, headers, body).await
        },
    )
    .await?;
    gone()?;
    let current = app.read(|tx| read_subscription(tx, id))?.unwrap();
    assert_ne!(current.generation, previous.generation);
    assert!(current.live(now()));
    Ok(())
}

#[tokio::test]
async fn verified_renewal_preserves_the_unsent_running_reminder_exactly_once() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let request = params(17);
    subscribe(&app, &principal, &request, echo).await?;
    app.write(|tx| {
        tx.save_task(&json!({
            "id":"running","slot_id":"dot-a","provider":"dot","queue":QUEUE,
            "revision":3,"internal_phase":"claimed_by_model","message_seq":0,"created_at":now(),
            "claimed_at":now(),"lease_expires_at":now()+50_000,"reminders":1
        }))?;
        let task = tx.require("task:running")?;
        outbox::enqueue(tx, &task, "task.available")
    })?;
    flag_suspect(&app, "dot-a", now())?;
    subscribe(&app, &principal, &request, echo).await?;
    assert_eq!(outbox::deliver_due_for_test(&app, now(), 200)?, 1);
    assert_eq!(outbox::deliver_due_for_test(&app, now() + 1, 200)?, 0);
    Ok(())
}

#[tokio::test]
async fn verified_new_callback_survives_unsubscribing_old_callback() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let principal = account(&app, "dot-a")?;
    let old_request = params(17);
    let old_reply = subscribe(&app, &principal, &old_request, echo).await?;
    let old_id = old_reply["id"].as_str().unwrap();
    app.write(|tx| {
        tx.save_task(&json!({
            "id":"finishing","slot_id":"dot-a","provider":"dot","queue":QUEUE,
            "revision":9,"internal_phase":"claimed_by_model","message_seq":0,"created_at":now(),
            "claimed_at":now(),"lease_expires_at":now()+55_000,"reminders":2
        }))?;
        let task = tx.require("task:finishing")?;
        outbox::enqueue(tx, &task, "task.available")
    })?;
    flag_suspect(&app, "dot-a", now())?;
    assert!(doorbell::recommended(
        &app.read(|tx| tx.require("acct:dot-a"))?,
        now()
    ));

    let mut new_request = params(34);
    new_request["delivery"]["url"] = json!("https://replacement.example.com/events");
    let new_reply = subscribe(&app, &principal, &new_request, echo).await?;
    let new_id = new_reply["id"].as_str().unwrap();
    assert_ne!(new_id, old_id);
    // V2.2.20: verified new callback unlocks immediate half-open reprobe while keeping execution suspicion until real claim
    let recovered = app.read(|tx| tx.require("acct:dot-a"))?;
    assert!(doorbell::recommended(&recovered, now()));
    assert_eq!(recovered["dot_reprobe_immediate"], true);
    assert!(doorbell::reprobe_promote_ready(
        &recovered,
        None,
        now(),
        now()
    ));
    let both = app.read(|tx| slot_subscription_health(tx, "dot-a", now()))?;
    assert_eq!(both["active_count"], 2);

    rpc(&app, &principal, "events/unsubscribe", &old_request).await?;
    let old = app.read(|tx| read_subscription(tx, old_id))?.unwrap();
    assert!(!old.active);
    let new = app.read(|tx| read_subscription(tx, new_id))?.unwrap();
    assert!(new.live(now()));
    assert_eq!(outbox::deliver_due_for_test(&app, now(), 200)?, 1);
    assert_eq!(outbox::deliver_due_for_test(&app, now() + 1, 200)?, 0);
    let health = app.read(|tx| slot_subscription_health(tx, "dot-a", now()))?;
    assert_eq!(health["live"], true);
    assert_eq!(health["active_count"], 1);
    assert_eq!(app.read(|tx| tx.require("acct:dot-a"))?, recovered);
    Ok(())
}
