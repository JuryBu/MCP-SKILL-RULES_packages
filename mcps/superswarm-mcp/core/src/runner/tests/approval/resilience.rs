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

#[test]
fn clear_reason_wire_validation_accepts_legacy_omission_and_rejects_misuse() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let issued = claim.claimed_at + 90_000;
    claim.expect_probe(issued, claim.claimed_at)?;

    let legacy_omitted: crate::runner::approval::Report =
        serde_json::from_value(claim.request("clear", Value::Null))?;
    assert_eq!(legacy_omitted.clear_reason, None);

    let mut explicit_null = claim.request("clear", Value::Null);
    explicit_null["clear_reason"] = Value::Null;
    let parsed_null: crate::runner::approval::Report = serde_json::from_value(explicit_null)?;
    assert_eq!(parsed_null.clear_reason, None);

    let mut generating = claim.request("clear", Value::Null);
    generating["clear_reason"] = json!("generating");
    let parsed_generating: crate::runner::approval::Report = serde_json::from_value(generating)?;
    assert_eq!(
        parsed_generating.clear_reason,
        Some(crate::runner::approval::ClearReason::Generating)
    );

    let mut invalid_variant = claim.request("clear", Value::Null);
    invalid_variant["clear_reason"] = json!("loading");
    assert!(serde_json::from_value::<crate::runner::approval::Report>(invalid_variant).is_err());

    let before = task(&app)?;
    for (outcome, kind) in [
        (TRANSIENT, Value::Null),
        ("finished_without_complete", Value::Null),
        (REFUSAL, Value::Null),
        ("auto_approved", json!("sandbox_run_command")),
        ("waiting_approval", json!("other_confirmation")),
    ] {
        let mut wrong = claim.request(outcome, kind);
        wrong["clear_reason"] = json!("generating");
        let error = claim
            .runner
            .report(wrong, issued + 1)
            .expect_err("non-clear outcome with clear_reason must be rejected");
        assert_eq!(error.to_string(), "INVALID_REQUEST");
        assert_eq!(task(&app)?, before);
    }

    let applied = claim.apply("clear", Value::Null, issued + 2)?;
    assert!(applied["runner_approval"].get("clear_reason").is_none());
    assert!(applied["runner_approval"].get("lease_extended").is_none());
    Ok(())
}

#[tokio::test]
async fn clear_reason_http_route_rejects_unknown_and_non_clear_with_bad_request() -> Result<()> {
    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use tower::ServiceExt;

    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let secret = token();
    claim.runner.credentials.digest = sha(&secret);
    let at = now();
    amend(&app, |task| {
        task["claimed_at"] = json!(at - 91_000);
        task["last_heartbeat_at"] = json!(at - 91_000);
        task["lease_expires_at"] = json!(at + 600_000);
    })?;
    let runner_id = claim.runner.credentials.runner_id.clone();
    app.write(|tx| {
        let key = format!("device:{runner_id}");
        let mut device = tx.require(&key)?;
        device["hash"] = json!(claim.runner.credentials.digest);
        tx.put(&key, &device)
    })?;
    claim.expect_probe(at, at - 91_000)?;
    let before = task(&app)?;
    let service = crate::runner::router().with_state(app.clone());

    let mut unknown_reason = claim.request("clear", Value::Null);
    unknown_reason["clear_reason"] = json!("loading");
    let mut wrong_outcome = claim.request(TRANSIENT, Value::Null);
    wrong_outcome["clear_reason"] = json!("generating");

    for payload in [unknown_reason, wrong_outcome] {
        let request = Request::post("/runner/v1/approval_report")
            .header("authorization", format!("Bearer {secret}"))
            .header("content-type", "application/json")
            .header("x-runner-id", &claim.runner.credentials.runner_id)
            .header("x-approval-ref", format!("probe:{}", claim.runner.sequence))
            .body(Body::from(payload.to_string()))?;
        let response = service.clone().oneshot(request).await?;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body: Value = serde_json::from_slice(&to_bytes(response.into_body(), 4096).await?)?;
        assert_eq!(body["error"]["code"], "INVALID_REQUEST");
        assert_eq!(task(&app)?, before);
    }
    Ok(())
}

#[test]
fn nudge_extends_short_remaining_lease_safely_and_caps_at_two() -> Result<()> {
    {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let expires = task(&app)?["lease_expires_at"].as_u64().unwrap();
        let issued = expires - 900_001;
        claim.expect_probe(issued, claim.claimed_at)?;
        let at = issued + 1;
        assert_eq!(
            claim
                .runner
                .report(claim.request(TRANSIENT, Value::Null), at)?["applied"],
            true
        );
        let state = task(&app)?;
        assert_eq!(state["runner_approval"]["nudge_status"], "queued");
        assert_eq!(state["lease_expires_at"], expires);
        assert!(state["nudge_lease_extends"].is_null());
    }

    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let io_last_at = claim.claimed_at + 10_000;
    amend(&app, |task| {
        task["ws_io"] = json!({
            "gen": task["lease_generation"],
            "last_at": io_last_at,
            "window_ms": 120_000,
            "left_ms": 420_000
        });
    })?;
    let initial_expires = task(&app)?["lease_expires_at"].as_u64().unwrap();
    let first_issued = initial_expires - 480_000;
    claim.expect_probe(first_issued, io_last_at)?;
    let first_at = first_issued + 1;
    assert_eq!(
        claim
            .runner
            .report(claim.request(TRANSIENT, Value::Null), first_at)?["applied"],
        true
    );
    let after_first = task(&app)?;
    let first_deadline = first_at + 1_200_000;
    assert_eq!(after_first["runner_approval"]["nudge_status"], "queued");
    assert_eq!(after_first["auto_nudge_count"], 1);
    assert_eq!(after_first["nudge_lease_extends"], 1);
    assert_eq!(after_first["lease_expires_at"], first_deadline);
    assert_eq!(
        after_first["recovery_ticket"]["expires_at"],
        first_at + 900_000
    );
    assert_eq!(after_first["ws_io"]["last_at"], io_last_at);
    assert_eq!(after_first["ws_io"]["left_ms"], 420_000);
    assert_eq!(after_first["ws_io"]["window_ms"], 300_000);
    assert_eq!(lifecycle::last_activity_at(&after_first), Some(io_last_at));

    let settle = |claim: &mut ApprovalClaim<'_>, seq: u64, tag: &str, at: u64| -> Result<()> {
        let dispatch = claim.runner.pull(tag, at)?;
        let op = dispatch["op_id"].as_str().unwrap();
        assert_eq!(
            begin(
                &app,
                &claim.runner.credentials,
                claim.runner.session_gen,
                &dispatch,
                seq,
                op,
                at + 1
            )?["permit_granted"],
            true
        );
        report(
            &app,
            &claim.runner.credentials,
            claim.runner.session_gen,
            &dispatch,
            seq,
            op,
            "prompt_sent_unconfirmed",
            at + 2,
        )?;
        claim.ledger["message_seq"] = json!(seq);
        claim.ledger["op_id"] = json!(op);
        claim.heartbeat(at + 3)?;
        Ok(())
    };
    settle(&mut claim, 1, "nudge_ext_1", first_at + 2)?;

    let second_issued = first_deadline - 600_000;
    claim.expect_probe(second_issued, io_last_at)?;
    let second_at = second_issued + 1;
    assert_eq!(
        claim.runner.report(
            claim.request("finished_without_complete", Value::Null),
            second_at
        )?["applied"],
        true
    );
    let after_second = task(&app)?;
    let second_deadline = second_at + 1_200_000;
    assert_eq!(after_second["runner_approval"]["nudge_status"], "queued");
    assert_eq!(after_second["auto_nudge_count"], 2);
    assert_eq!(after_second["nudge_lease_extends"], 2);
    assert_eq!(after_second["lease_expires_at"], second_deadline);
    settle(&mut claim, 2, "nudge_ext_2", second_at + 2)?;

    amend(&app, |task| {
        task["auto_nudge_count"] = json!(1);
    })?;
    let capped_issued = second_deadline - 300_000;
    claim.expect_probe(capped_issued, io_last_at)?;
    let capped_at = capped_issued + 1;
    assert_eq!(
        claim
            .runner
            .report(claim.request(TRANSIENT, Value::Null), capped_at)?["applied"],
        true
    );
    let after_capped = task(&app)?;
    assert_eq!(after_capped["runner_approval"]["nudge_status"], "queued");
    assert_eq!(after_capped["nudge_lease_extends"], 2);
    assert_eq!(after_capped["lease_expires_at"], second_deadline);
    Ok(())
}

#[test]
fn generating_clear_extends_up_to_four_times_while_static_clear_never_extends() -> Result<()> {
    {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let expires = task(&app)?["lease_expires_at"].as_u64().unwrap();
        let first_issued = expires - 300_000;
        claim.expect_probe(first_issued, claim.claimed_at)?;
        let first = claim.apply("clear", Value::Null, first_issued + 1)?;
        assert_eq!(first["lease_expires_at"], expires);
        assert!(first["generating_lease_extends"].is_null());
        assert!(first["runner_approval"].get("clear_reason").is_none());
        assert!(first["runner_approval"].get("lease_extended").is_none());

        let second_issued = expires - 100_000;
        claim.expect_probe(second_issued, claim.claimed_at)?;
        let mut explicit_null = claim.request("clear", Value::Null);
        explicit_null["clear_reason"] = Value::Null;
        assert_eq!(
            claim.runner.report(explicit_null, second_issued + 1)?["applied"],
            true
        );
        let second = task(&app)?;
        assert_eq!(second["lease_expires_at"], expires);
        assert!(second["generating_lease_extends"].is_null());
        assert!(second["runner_approval"].get("clear_reason").is_none());
        assert!(second["runner_approval"].get("lease_extended").is_none());
    }

    {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let expires = task(&app)?["lease_expires_at"].as_u64().unwrap();
        let issued = expires - 900_001;
        claim.expect_probe(issued, claim.claimed_at)?;
        let mut generating = claim.request("clear", Value::Null);
        generating["clear_reason"] = json!("generating");
        assert_eq!(
            claim.runner.report(generating, issued + 1)?["applied"],
            true
        );
        let state = task(&app)?;
        assert_eq!(state["lease_expires_at"], expires);
        assert!(state["generating_lease_extends"].is_null());
        assert_eq!(state["runner_approval"]["clear_reason"], "generating");
        assert!(state["runner_approval"].get("lease_extended").is_none());
    }

    {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let io_last_at = claim.claimed_at + 10_000;
        amend(&app, |task| {
            task["ws_io"] = json!({
                "gen": task["lease_generation"],
                "last_at": io_last_at,
                "window_ms": 120_000,
                "left_ms": 510_000
            });
        })?;
        let mut expected_deadline = task(&app)?["lease_expires_at"].as_u64().unwrap();
        for round in 1..=5_u64 {
            let remaining = if round <= 4 { 600_000 } else { 300_000 };
            let issued = expected_deadline - remaining;
            claim.expect_probe(issued, io_last_at)?;
            let at = issued + 1;
            let mut generating = claim.request("clear", Value::Null);
            generating["clear_reason"] = json!("generating");
            assert_eq!(claim.runner.report(generating, at)?["applied"], true);
            let state = task(&app)?;
            assert_eq!(state["runner_approval"]["clear_reason"], "generating");
            assert_eq!(state["ws_io"]["last_at"], io_last_at);
            assert_eq!(state["ws_io"]["left_ms"], 510_000);
            assert_eq!(state["ws_io"]["window_ms"], 300_000);
            assert_eq!(lifecycle::last_activity_at(&state), Some(io_last_at));
            if round <= 4 {
                expected_deadline += 900_000;
                assert!(expected_deadline >= at + 900_000);
                assert_eq!(state["lease_expires_at"], expected_deadline);
                assert_eq!(state["generating_lease_extends"], round);
                assert_eq!(state["runner_approval"]["lease_extended"], true);
            } else {
                assert_eq!(state["lease_expires_at"], expected_deadline);
                assert_eq!(state["generating_lease_extends"], 4);
                assert!(state["runner_approval"].get("lease_extended").is_none());
            }
        }
    }

    {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let expires = task(&app)?["lease_expires_at"].as_u64().unwrap();
        let at = expires - 300_000;
        claim
            .runner
            .heartbeat(at - 1, &[claim.ledger.clone()], false)?;
        steer(&app, 1, "follow_up_gen", at)?;
        let follow_up = claim.runner.pull("follow_up_gen_pull", at + 1)?;
        assert_eq!(follow_up["action_kind"], "follow_up");
        let mut generating = claim.request("clear", Value::Null);
        generating["clear_reason"] = json!("generating");
        assert_eq!(claim.runner.report(generating, at + 2)?["applied"], true);
        let state = task(&app)?;
        assert_eq!(state["lease_expires_at"], expires);
        assert!(state["generating_lease_extends"].is_null());
        assert!(state["runner_approval"].get("clear_reason").is_none());
        assert!(state["runner_approval"].get("lease_extended").is_none());
    }

    {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        app.write(|tx| {
            let key = format!("task:{FIRST}");
            let mut current = tx.require(&key)?;
            current["purpose"] = json!("speed_sample");
            tx.put(&key, &current)
        })?;
        let expires = task(&app)?["lease_expires_at"].as_u64().unwrap();
        let issued = expires - 300_000;
        claim.expect_probe(issued, claim.claimed_at)?;
        let mut generating = claim.request("clear", Value::Null);
        generating["clear_reason"] = json!("generating");
        assert_eq!(
            claim.runner.report(generating, issued + 1)?["applied"],
            true
        );
        let state = task(&app)?;
        assert_eq!(state["lease_expires_at"], expires);
        assert!(state["generating_lease_extends"].is_null());
        assert!(state["runner_approval"].get("clear_reason").is_none());
        assert!(state["runner_approval"].get("lease_extended").is_none());
    }

    // 红队 A-01 / A-04 回归：已过期死租约在 nudge 中绝不零值坍缩复活；换代 lease_generation 清零计数
    {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let expires = task(&app)?["lease_expires_at"].as_u64().unwrap();
        app.write(|tx| {
            let mut current = tx.require(&format!("task:{FIRST}"))?;
            let status = crate::runner::approval::nudge(tx, &mut current, expires, false)?;
            assert_eq!(status, "deferred");
            assert_eq!(current["lease_expires_at"], expires);
            assert!(current["nudge_lease_extends"].is_null());
            Ok(())
        })?;
        // 模拟旧代(gen=0)已用满 4 次 generating 延租，当前新代(gen=1)自动清零并允许新代延租
        amend(&app, |t| {
            t["lease_extend_generation"] = json!(0);
            t["generating_lease_extends"] = json!(4);
        })?;
        let issued = expires - 600_000;
        claim.expect_probe(issued, claim.claimed_at)?;
        let mut generating = claim.request("clear", Value::Null);
        generating["clear_reason"] = json!("generating");
        assert_eq!(
            claim.runner.report(generating, issued + 1)?["applied"],
            true
        );
        let after_gen = task(&app)?;
        assert_eq!(after_gen["lease_extend_generation"], 1);
        assert_eq!(after_gen["generating_lease_extends"], 1);
        assert_eq!(after_gen["lease_expires_at"], expires + 900_000);
    }

    // 红队 A-03 回归：短默认 TTL (900s) 合法心跳不倒退砍短已软延长的租约
    {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 900)?;
        let expires = task(&app)?["lease_expires_at"].as_u64().unwrap();
        let issued = expires - 600_000;
        claim.expect_probe(issued, claim.claimed_at)?;
        let at = issued + 1;
        let mut generating = claim.request("clear", Value::Null);
        generating["clear_reason"] = json!("generating");
        assert_eq!(claim.runner.report(generating, at)?["applied"], true);
        let extended = task(&app)?["lease_expires_at"].as_u64().unwrap();
        assert_eq!(extended, expires + 900_000);
        let account = app.read(|tx| tx.require(&format!("acct:{SLOT}")))?;
        let lease_token = {
            let token = crate::token();
            amend(&app, |t| t["lease_hash"] = json!(crate::sha(&token)))?;
            token
        };
        let hb = lifecycle::call(
            &app,
            &account,
            "heartbeat_task",
            &json!({"task_id": FIRST, "lease_token": lease_token}),
            0,
        )?;
        assert!(
            hb["lease_expires_at"].as_u64().unwrap() >= extended,
            "默认心跳不应缩短软延租后的租约截止时间"
        );
    }
    Ok(())
}

#[test]
fn stale_activity_probe_report_releases_page_lock_without_applying_outcome() -> Result<()> {
    for outcome in ["clear", "finished_without_complete"] {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let issued = claim.claimed_at + 90_000;
        claim.expect_probe(issued, claim.claimed_at)?;
        let expected_ref = format!(
            "probe:{}",
            task(&app)?["approval_probe_pending"]["heartbeat_seq"]
                .as_u64()
                .unwrap()
        );
        // 模拟探针开页期间模型独立上报进度刷新了 last_activity_at
        amend(&app, |t| {
            t["progress"] = json!({"at": issued + 500, "summary": "模型活跃"});
        })?;
        // 在执行器发回关页后的 approval_report 前，物理页锁仍必须保持为 true（零抢页）
        let runner_state = app
            .read(|tx| crate::runner::Runner::load(tx, &claim.runner.credentials.runner_id))?
            .unwrap();
        assert!(app.read(|tx| Ok(crate::runner::approval::holds_page(
            tx,
            &task(&app)?,
            &runner_state,
            issued + 1_000
        )))?);
        // 不匹配的 probe_ref 绝不能误清在途探针锁
        let wrong_reply = claim.runner.report_with_ref(
            claim.request(outcome, Value::Null),
            Some("probe:99999"),
            issued + 1_000,
        )?;
        assert_eq!(wrong_reply["applied"], false);
        assert!(app.read(|tx| Ok(crate::runner::approval::holds_page(
            tx,
            &task(&app)?,
            &runner_state,
            issued + 1_000
        )))?);
        // 执行器关页后发回同源 probe_ref 报告：业务结论因新活动忽略(applied=false)，同时安全解除幽灵页锁
        let reply = claim.runner.report_with_ref(
            claim.request(outcome, Value::Null),
            Some(&expected_ref),
            issued + 1_200,
        )?;
        assert_eq!(reply["applied"], false);
        let after = task(&app)?;
        assert!(after["approval_probe_pending"].is_null());
        assert!(after["runner_approval"].is_null());
        assert!(!app.read(|tx| Ok(crate::runner::approval::holds_page(
            tx,
            &after,
            &runner_state,
            issued + 1_200
        )))?);
    }
    Ok(())
}

#[test]
fn pending_steer_and_file_busy_probe_report_both_release_page_lock_without_409() -> Result<()> {
    // 1. pending_steers 递增 message_seq 后，执行器关页回报同源 probe_ref 仍须释放 approval_probe_pending
    let (_dir1, app1) = crate::test_app()?;
    let mut claim1 = ApprovalClaim::single(&app1, 1800)?;
    let issued1 = claim1.claimed_at + 90_000;
    claim1.expect_probe(issued1, claim1.claimed_at)?;
    let ref1 = format!(
        "probe:{}",
        task(&app1)?["approval_probe_pending"]["heartbeat_seq"]
            .as_u64()
            .unwrap()
    );
    amend(&app1, |t| {
        t["message_seq"] = json!(1);
    })?;
    let r1 = claim1.runner.report_with_ref(
        claim1.request("clear", Value::Null),
        Some(&ref1),
        issued1 + 500,
    )?;
    assert_eq!(r1["applied"], false);
    assert!(task(&app1)?["approval_probe_pending"].is_null());
    assert!(task(&app1)?["runner_approval"].is_null());

    // 2. 模型正在文件写入预留(file_busy)期间，执行器关页发回同源报告绝不抛 TASK_IO_BUSY，且立刻释放 holds_page
    let (_dir2, app2) = crate::test_app()?;
    let mut claim2 = ApprovalClaim::single(&app2, 1800)?;
    let issued2 = claim2.claimed_at + 90_000;
    claim2.expect_probe(issued2, claim2.claimed_at)?;
    let ref2 = format!(
        "probe:{}",
        task(&app2)?["approval_probe_pending"]["heartbeat_seq"]
            .as_u64()
            .unwrap()
    );
    amend(&app2, |t| {
        t["progress"] = json!({"at": issued2 + 200, "summary": "正写产物"});
    })?;
    let runner_state = app2
        .read(|tx| crate::runner::Runner::load(tx, &claim2.runner.credentials.runner_id))?
        .unwrap();
    // 在真实 file_write(Some(FIRST)) 预留期内调用 approval_report：绝不抛 TASK_IO_BUSY(409)，且 holds_page 立刻降为 false
    app2.file_write(Some(FIRST), |_staged| {
        let r2 = claim2.runner.report_with_ref(
            claim2.request("clear", Value::Null),
            Some(&ref2),
            issued2 + 400,
        )?;
        assert_eq!(r2["applied"], false);
        assert!(!app2.read(|tx| Ok(crate::runner::approval::holds_page(
            tx,
            &task(&app2)?,
            &runner_state,
            issued2 + 400
        )))?);
        Ok(())
    })?;
    Ok(())
}
