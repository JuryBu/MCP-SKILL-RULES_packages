use super::*;
use crate::{now, text};

const TRANSIENT: &str = "platform_transient_error";
const REFUSAL: &str = "policy_refusal";

#[test]
fn a_consumed_hint_confirms_only_its_own_dispatch_even_if_the_send_report_is_missing() -> Result<()>
{
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let issued = now() - 1000;
    claim.claimed_at = issued - 90_000;
    amend(&app, |task| task["claimed_at"] = json!(claim.claimed_at))?;
    claim.expect_probe(issued, claim.claimed_at)?;
    claim
        .runner
        .report(claim.request(TRANSIENT, Value::Null), issued + 1)?;
    let dispatch = claim.runner.pull("lost_report", issued + 2)?;
    let op = text(&dispatch, "op_id")?;
    let runner = &claim.runner.credentials;
    let session = claim.runner.session_gen;
    assert_eq!(
        begin(&app, runner, session, &dispatch, 1, op, issued + 3)?["permit_granted"],
        true
    );
    let account = app.read(|tx| tx.require(&format!("acct:{SLOT}")))?;
    let response = lifecycle::call(
        &app,
        &account,
        "claim_task",
        &json!({"task_id":FIRST,"claim_token_hint":hint(&dispatch)}),
        10,
    )?;
    let recovered = task(&app)?;
    assert!(recovered["runner_gates"]["1"]["recovery_received_at"].is_u64());
    assert!(
        report(
            &app,
            runner,
            session,
            &dispatch,
            1,
            "wrong",
            "reconcile_unknown",
            issued + 1200
        )
        .is_err()
    );
    for late in [
        "reconcile_unknown",
        "reconcile_confirmed_failed",
        "dispatch_failed",
        "prompt_sent_unconfirmed",
    ] {
        report(&app, runner, session, &dispatch, 1, op, late, issued + 1300)?;
    }
    app.write(|tx| lease::tick(tx, &policy(), issued + policy().grace_sec * 1000 + 2000))?;
    assert_eq!(task(&app)?, recovered);
    let result = lifecycle::call(
        &app,
        &account,
        "complete_task",
        &json!({"task_id":FIRST,"lease_token":response["lease_token"],"result":"saved"}),
        10,
    )?;
    assert_eq!(result["task"]["status"], "completed");
    Ok(())
}

#[test]
fn expired_recovery_between_pull_and_send_denies_the_permit() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 3600)?;
    let issued = claim.claimed_at + 90_000;
    claim.expect_probe(issued, claim.claimed_at)?;
    claim
        .runner
        .report(claim.request(TRANSIENT, Value::Null), issued + 1)?;
    let end = issued + 900_001;
    claim.heartbeat(end - 10)?;
    let dispatch = claim.runner.pull("near_expiry", end - 8)?;
    let operation = text(&dispatch, "op_id")?;
    assert!(!hint(&dispatch).is_empty());
    let receipt = begin(
        &app,
        &claim.runner.credentials,
        claim.runner.session_gen,
        &dispatch,
        1,
        operation,
        end,
    )?;
    assert_eq!(receipt["permit_granted"], false);
    assert!(task(&app)?["runner_gates"]["1"]["send_permitted_at"].is_null());
    Ok(())
}

fn amend(app: &App, edit: impl FnOnce(&mut Value)) -> Result<()> {
    app.write(|tx| {
        let mut current = tx.require(&format!("task:{FIRST}"))?;
        edit(&mut current);
        tx.save_task(&current)
    })
}

async fn collect(app: &App, view: &str) -> Result<Value> {
    let result = crate::local::call(
        app,
        "swarm_collect",
        &json!({"task_ids":[FIRST],"view":view,"verify_checksums":false}),
    )
    .await?;
    Ok(if view == "compact" {
        result["rows"][0][10].clone()
    } else {
        result["tasks"][0].clone()
    })
}

fn hint(dispatch: &Value) -> &str {
    let prompt = dispatch["claim_prompt"].as_str().unwrap();
    let value = prompt
        .split_once("claim_token_hint=")
        .unwrap()
        .1
        .split('。')
        .next()
        .unwrap();
    assert_eq!(value.len(), 64);
    value
}

#[tokio::test]
async fn both_automatic_prompts_carry_a_private_one_time_hint_only_on_the_wire() -> Result<()> {
    for reason in [TRANSIENT, "finished_without_complete"] {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let issued = now() - 1000;
        claim.claimed_at = issued - 90_000;
        amend(&app, |task| {
            task["claimed_at"] = json!(claim.claimed_at);
            if reason == TRANSIENT {
                task["upload_generation"] = Value::Null;
            }
        })?;
        claim.expect_probe(issued, claim.claimed_at)?;
        let request = claim.request(reason, Value::Null);
        assert_eq!(claim.runner.report(request, issued + 1)?["applied"], true);
        let dispatch = claim.runner.pull("rescue", issued + 2)?;
        assert_eq!(dispatch["action_kind"], "follow_up");
        assert!(dispatch["claim_token_hint"].is_null());
        let secret = hint(&dispatch);
        let retry = claim.runner.pull("rescue", issued + 3)?;
        assert!(hint(&retry) == secret);
        let before = task(&app)?;
        assert!(!before.to_string().contains(secret));
        assert_eq!(before["recovery_claim_hash"], crate::sha(secret));
        assert!(
            !before["steers"][0]["prompt"]
                .as_str()
                .unwrap()
                .contains("claim_token_hint")
        );
        let view = collect(&app, "full").await?;
        assert_eq!(view["approval_state"]["outcome"], reason);
        assert!(!view.to_string().contains(secret));
        let account = app.read(|tx| tx.require(&format!("acct:{SLOT}")))?;
        let rotate = || {
            lifecycle::call(
                &app,
                &account,
                "claim_task",
                &json!({"task_id":FIRST,"claim_token_hint":secret}),
                10,
            )
        };
        assert!(rotate().is_err());
        let op = dispatch["op_id"].as_str().unwrap();
        let session = claim.runner.session_gen;
        let credentials = &claim.runner.credentials;
        assert_eq!(
            begin(&app, credentials, session, &dispatch, 1, op, issued + 4)?["permit_granted"],
            true
        );
        report(
            &app,
            credentials,
            session,
            &dispatch,
            1,
            op,
            "prompt_sent_unconfirmed",
            issued + 5,
        )?;
        let response = rotate()?;
        assert_eq!(response["recovered"], true);
        assert_eq!(response["lease_generation"], dispatch["lease_generation"]);
        assert!(rotate().is_err());
        let after = task(&app)?;
        assert_eq!(
            after["upload_generation"],
            after["lease_generation"].as_u64().unwrap() + 1
        );
        assert_eq!(after["claimed_at"], before["claimed_at"]);
        assert_eq!(after["lease_expires_at"], before["lease_expires_at"]);
        assert_eq!(after["auto_nudge_count"], 1);
        assert!(after["recovery_claim_hash"].is_null());
        assert_eq!(
            after["runner_gates"]["1"]["stage"],
            "prompt_sent_unconfirmed"
        );
        claim.ledger["message_seq"] = json!(1);
        claim.ledger["op_id"] = json!(op);
        let beat = claim.heartbeat(now() + 1)?;
        assert_eq!(beat["release_pages"], json!([]));
        let slot = app.read(|tx| presence::Slot::load(tx, SLOT))?;
        assert_eq!(slot.holds.len(), 1);
        assert_eq!(
            dispatch["lease_generation"],
            slot.holds[0].lease.lease_generation
        );
        let result = lifecycle::call(
            &app,
            &account,
            "complete_task",
            &json!({"task_id":FIRST,"lease_token":response["lease_token"],"result":"recovered work"}),
            10,
        )?;
        assert_eq!(result["task"]["id"], FIRST);
        assert_eq!(app.read(|tx| tx.scan("usage:"))?.len(), 1);
    }
    Ok(())
}

#[test]
fn transient_errors_are_capped_and_do_not_double_count_replays() -> Result<()> {
    check_nudge_limit([TRANSIENT; 3])
}

#[test]
fn alternating_errors_and_unfinished_work_share_the_nudge_limit() -> Result<()> {
    let stopped = "finished_without_complete";
    check_nudge_limit([TRANSIENT, stopped, TRANSIENT])?;
    check_nudge_limit([stopped, TRANSIENT, stopped])
}

fn check_nudge_limit(outcomes: [&str; 3]) -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 3600)?;
    let origin = claim.claimed_at;
    let mut issued = origin + 90_000;
    for index in 1..=3 {
        claim.expect_probe(issued, origin)?;
        let request = claim.request(outcomes[index as usize - 1], Value::Null);
        let reference = format!("probe:{}", claim.runner.sequence);
        assert_eq!(
            claim.runner.report(request.clone(), issued + 1)?["applied"],
            true
        );
        assert_eq!(
            claim
                .runner
                .report_with_ref(request, Some(&reference), issued + 2)?["applied"],
            false
        );
        assert_eq!(task(&app)?["auto_nudge_count"], index.min(2));
        let dispatch = claim
            .runner
            .pull(&format!("transient_{index}"), issued + 3)?;
        if index == 3 {
            assert!(dispatch.is_null());
            assert_eq!(
                task(&app)?["runner_approval"]["nudge_status"],
                "manual_review"
            );
            break;
        }
        let op = dispatch["op_id"].as_str().unwrap();
        assert_eq!(
            begin(
                &app,
                &claim.runner.credentials,
                claim.runner.session_gen,
                &dispatch,
                index,
                op,
                issued + 4
            )?["permit_granted"],
            true
        );
        report(
            &app,
            &claim.runner.credentials,
            claim.runner.session_gen,
            &dispatch,
            index,
            op,
            "prompt_sent_unconfirmed",
            issued + 5,
        )?;
        claim.ledger["message_seq"] = json!(index);
        claim.ledger["op_id"] = json!(op);
        claim.heartbeat(issued + 6)?;
        issued += 180_001;
    }
    Ok(())
}

fn refusals_after_delivery(method: &str, replay: Option<u64>, stale: bool) -> Result<Value> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    amend(&app, |task| {
        task["lease_hash"] = json!(crate::sha("test-lease"));
        task["message_seq"] = json!(1);
        task["steers"] = json!([{
            "message_seq":1, "op_id":"note", "delivery_route":"pending_steers", "prompt":"note"
        }]);
        task["recovery_steers_through"] = json!(replay);
    })?;
    let account = app.read(|tx| tx.require(&format!("acct:{SLOT}")))?;
    let delivered = lifecycle::call(
        &app,
        &account,
        method,
        &json!({"task_id":FIRST, "lease_token":"test-lease", "summary":"working"}),
        10,
    )?;
    assert_eq!(delivered["pending_steers"][0]["op_id"], "note");
    let state = task(&app)?;
    assert_eq!(state["delivered_steer_seq"], 1);
    assert_eq!(state["acknowledged_steer_seq"], 0);
    assert_eq!(state["steer_lease_generation"], state["lease_generation"]);
    if stale {
        amend(&app, |task| task["steer_lease_generation"] = json!(0))?;
    }
    confirm_twice(&app, &mut claim)
}

fn confirm_twice(app: &App, claim: &mut ApprovalClaim<'_>) -> Result<Value> {
    let activity = lifecycle::last_activity_at(&task(app)?).unwrap();
    let first = activity + 90_000;
    for issued in [first, first + 180_001] {
        claim.expect_probe(issued, activity)?;
        let reply = claim.request(REFUSAL, Value::Null);
        assert_eq!(claim.runner.report(reply, issued + 1)?["applied"], true);
        if issued == first {
            assert_eq!(phase(&task(app)?), "claimed_by_model");
        }
    }
    task(app)
}

#[test]
fn progress_can_acknowledge_replay_while_delivering_new_input() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    amend(&app, |task| {
        task["lease_hash"] = json!(crate::sha("test-lease"));
        task["message_seq"] = json!(2);
        task["steer_lease_generation"] = task["lease_generation"].clone();
        task["delivered_steer_seq"] = json!(1);
        task["recovery_steers_through"] = json!(1);
        task["steers"] = json!([
            {"message_seq":1,"op_id":"old","delivery_route":"pending_steers","prompt":"old"},
            {"message_seq":2,"op_id":"new","delivery_route":"pending_steers","prompt":"new"}
        ]);
    })?;
    let account = app.read(|tx| tx.require(&format!("acct:{SLOT}")))?;
    let reply = lifecycle::call(
        &app,
        &account,
        "report_progress",
        &json!({"task_id":FIRST,"lease_token":"test-lease","summary":"working","ack_steer_seq":1}),
        10,
    )?;
    assert_eq!(reply["pending_steers"].as_array().unwrap().len(), 1);
    assert_eq!(reply["pending_steers"][0]["op_id"], "new");
    let state = task(&app)?;
    assert_eq!(state["acknowledged_steer_seq"], 1);
    assert_eq!(state["delivered_steer_seq"], 2);
    assert!(state["recovery_steers_through"].is_null());
    let end = confirm_twice(&app, &mut claim)?;
    assert_eq!(end["error"]["reason_code"], "POLICY_REFUSAL");
    Ok(())
}

#[test]
fn delivered_input_does_not_require_an_optional_ack_to_confirm_refusal() -> Result<()> {
    for method in ["heartbeat_task", "report_progress"] {
        let end = refusals_after_delivery(method, None, false)?;
        assert_eq!(phase(&end), "failed");
        assert_eq!(end["policy_refusal_count"], 2);
        assert_eq!(end["error"]["reason_code"], "POLICY_REFUSAL");
    }
    Ok(())
}

#[test]
fn recovery_replay_and_previous_generation_delivery_still_require_ack() -> Result<()> {
    for (method, replay, stale) in [
        ("report_progress", Some(0), false),
        ("heartbeat_task", Some(0), false),
        ("heartbeat_task", None, true),
    ] {
        let end = refusals_after_delivery(method, replay, stale)?;
        assert_eq!(phase(&end), "claimed_by_model");
        assert_eq!(end["policy_refusal_count"], 1);
        assert_eq!(end["runner_approval"]["input_unconfirmed"], true);
    }
    Ok(())
}

#[tokio::test]
async fn independent_refusals_stop_once_with_notice_and_intact_manifest() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    amend(&app, |task| {
        task["notify_caller"] = json!({"host":"codex","conversation_id":"test-owner"});
        task["manifest"] = json!([{"file_id":"final","rel_path":"saved.txt","total_bytes":3,"sha256":crate::sha("abc"),"target_root":"outbox"}]);
    })?;
    let first = claim.claimed_at + 90_000;
    claim.expect_probe(first, claim.claimed_at)?;
    let reply = claim.request(REFUSAL, Value::Null);
    let first_reference = format!("probe:{}", claim.runner.sequence);
    for reason in [REFUSAL, TRANSIENT] {
        let invalid = claim.request(reason, json!("other_confirmation"));
        assert!(claim.runner.report(invalid, first + 1).is_err());
        for reference in [None, Some("probe:0"), Some("follow_up:test")] {
            assert_eq!(
                claim.runner.report_with_ref(
                    claim.request(reason, Value::Null),
                    reference,
                    first + 1
                )?["applied"],
                false
            );
        }
    }
    assert_eq!(
        claim.runner.report(reply.clone(), first + 2)?["applied"],
        true
    );
    assert_eq!(
        claim
            .runner
            .report_with_ref(reply.clone(), Some(&first_reference), first + 3)?["applied"],
        false
    );
    let once = task(&app)?;
    assert_eq!(phase(&once), "claimed_by_model");
    assert_eq!(once["policy_refusal_count"], 1);
    assert_eq!(once["steers"], json!([]));
    assert!(once["recovery_claim_hash"].is_null());
    let view = collect(&app, "summary").await?;
    assert_eq!(view["approval_state"]["outcome"], REFUSAL);
    assert_eq!(view["approval_state"]["policy_refusal_count"], 1);
    assert!(
        collect(&app, "compact")
            .await?
            .as_str()
            .unwrap()
            .contains("复核")
    );
    let second = first + 180_002;
    claim.expect_probe(second, claim.claimed_at)?;
    assert_eq!(
        claim
            .runner
            .report_with_ref(reply.clone(), Some(&first_reference), second + 1)?["applied"],
        false
    );
    assert_eq!(
        claim.runner.report(reply.clone(), second + 2)?["applied"],
        true
    );
    assert_eq!(claim.runner.report(reply, second + 3)?["applied"], false);
    let end = task(&app)?;
    assert_eq!(phase(&end), "failed");
    assert_eq!(end["policy_refusal_count"], 2);
    assert_eq!(end["manifest"], once["manifest"]);
    assert_eq!(end["error"]["reason_code"], "POLICY_REFUSAL");
    for view in ["summary", "tail", "full"] {
        let item = collect(&app, view).await?;
        assert_eq!(item["error"]["code"], "TASK_FAILED");
        assert_eq!(item["error"]["reason_code"], "POLICY_REFUSAL");
        assert_eq!(item["artifact_count"], 1);
    }
    assert!(
        collect(&app, "compact")
            .await?
            .as_str()
            .unwrap()
            .contains("拒答")
    );
    assert_eq!(app.read(|tx| tx.scan("usage:"))?.len(), 1);
    let notices = app.read(|tx| tx.scan("notice:"))?;
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].1["stop_reason"], "policy_refusal");
    assert_eq!(
        claim.heartbeat(second + 4)?["release_pages"][0]["reason"],
        "failed"
    );
    claim.heartbeat(second + 5)?;
    assert!(
        app.read(|tx| presence::Slot::load(tx, SLOT))?
            .holds
            .is_empty()
    );
    Ok(())
}

#[test]
fn activity_sequence_changes_missed_probes_and_pending_input_break_refusal_streak() -> Result<()> {
    for scenario in [
        "heartbeat",
        "message",
        "unread",
        "unsent_follow_up",
        "clear",
        "missed",
        "same_tick",
    ] {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        if scenario == "unsent_follow_up" {
            amend(&app, |task| {
                task["message_seq"] = json!(1);
                task["steers"] = json!([{"message_seq":1,"op_id":"note","delivery_route":"follow_up","delivery_mode":"reopen_page"}]);
                task["runner_gates"]["1"] = json!({"op_id":"note","route":"follow_up","stage":"dispatch_failed",
                    "session_gen":1,"expires_at":1,"send_permitted_at":null});
            })?;
        }
        if scenario == "unread" {
            amend(&app, |task| {
                task["steers"] =
                    json!([{"message_seq":1,"op_id":"note","delivery_route":"pending_steers"}]);
                task["message_seq"] = json!(1);
            })?;
        }
        let first = claim.claimed_at + 90_000;
        claim.expect_probe(first, claim.claimed_at)?;
        let reply = claim.request(REFUSAL, Value::Null);
        claim.runner.report(reply.clone(), first + 1)?;
        let mut second = first + 180_001;
        match scenario {
            "heartbeat" => amend(&app, |task| task["last_heartbeat_at"] = json!(first + 1))?,
            "message" => amend(&app, |task| task["message_seq"] = json!(1))?,
            "clear" | "missed" => {
                claim.heartbeat(second)?;
                if scenario == "clear" {
                    claim
                        .runner
                        .report(claim.request("clear", Value::Null), second + 1)?;
                }
                second += 180_002;
            }
            _ => {}
        }
        assert_eq!(probes(&claim.heartbeat(second)?).len(), 1, "{scenario}");
        if scenario == "same_tick" {
            amend(&app, |task| task["last_heartbeat_at"] = json!(second))?;
        }
        let accepted = claim.runner.report(reply, second + 1)?;
        assert_eq!(accepted["applied"], scenario != "same_tick", "{scenario}");
        let current = task(&app)?;
        assert_eq!(phase(&current), "claimed_by_model", "{scenario}");
        assert_eq!(current["policy_refusal_count"], 1, "{scenario}");
        assert!(current["auto_nudge_count"].is_null());
    }
    Ok(())
}
