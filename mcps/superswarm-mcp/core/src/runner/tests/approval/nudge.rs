use super::*;

const FINISHED: &str = "finished_without_complete";
const TOOL: &str = "superswarm_mcp_tool";

#[test]
fn finished_probe_is_fenced_and_capped_without_extending_the_lease() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let claimed = claim.claimed_at;
    let expires = task(&app)?["lease_expires_at"].clone();
    let mut due = claimed + 90_000;
    for number in 1..=3_u64 {
        claim.expect_probe(due, claimed)?;
        let reference = format!("probe:{}", claim.runner.sequence);
        let request = claim.request(FINISHED, Value::Null);
        let before = task(&app)?;
        for wrong in [None, Some("probe:0"), Some("follow_up:wrong")] {
            assert_eq!(
                claim
                    .runner
                    .report_with_ref(request.clone(), wrong, due + 1)?["applied"],
                false
            );
        }
        assert!(
            claim
                .runner
                .report(claim.request(FINISHED, json!(TOOL)), due + 1)
                .is_err()
        );
        assert_eq!(task(&app)?, before);
        let at = due + 2;
        assert_eq!(claim.runner.report(request.clone(), at)?["applied"], true);
        let after = task(&app)?;
        assert_eq!(after["auto_nudge_count"], number.min(2));
        assert_eq!(after["message_seq"], number.min(2));
        assert_eq!(
            after["steers"].as_array().unwrap().len(),
            number.min(2) as usize
        );
        assert_eq!(after["lease_expires_at"], expires);
        assert_eq!(lifecycle::last_activity_at(&after), Some(claimed));
        assert_eq!(phase(&after), "claimed_by_model");
        assert_eq!(
            claim
                .runner
                .report_with_ref(request.clone(), Some(&reference), at + 1)?["applied"],
            false
        );
        assert_eq!(task(&app)?, after);
        let dispatch = claim.runner.pull(&format!("nudge_{number}"), at + 2)?;
        if number == 3 {
            assert_eq!(after["runner_approval"]["nudge_status"], "manual_review");
            assert!(dispatch.is_null());
            break;
        }
        assert_eq!(after["runner_approval"]["nudge_status"], "queued");
        assert_eq!(after["last_auto_nudge_at"], at);
        assert_eq!(dispatch["action_kind"], "follow_up");
        assert_eq!(dispatch["message_seq"], number);
        assert_eq!(
            dispatch["lease_generation"],
            claim.assignment["lease_generation"]
        );
        assert!(
            dispatch["claim_prompt"]
                .as_str()
                .unwrap()
                .contains("complete_task")
        );
        assert_eq!(dispatch["fallback_attachments"], json!([]));
        let op = dispatch["op_id"].as_str().unwrap();
        let bad_ref = format!("follow_up:{op}");
        assert_eq!(
            claim
                .runner
                .report_with_ref(request, Some(&bad_ref), at + 3)?["applied"],
            false
        );
        let credentials = &claim.runner.credentials;
        let session = claim.runner.session_gen;
        for (offset, expected) in [(4, true), (5, false)] {
            let grant = begin(
                &app,
                credentials,
                session,
                &dispatch,
                number,
                op,
                at + offset,
            )?;
            assert_eq!(grant["permit_granted"], expected);
        }
        report(
            &app,
            credentials,
            session,
            &dispatch,
            number,
            op,
            "prompt_sent_unconfirmed",
            at + 6,
        )?;
        claim.ledger["message_seq"] = json!(number);
        claim.ledger["op_id"] = json!(op);
        claim.heartbeat(at + 7)?;
        due = at + 180_000;
        assert!(probes(&claim.heartbeat(due - 1)?).is_empty());
    }
    Ok(())
}

#[test]
fn reopened_page_withdraws_the_unsent_nudge_and_retries_only_after_closure() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let at = claim.claimed_at + 90_000;
    claim.expect_probe(at, claim.claimed_at)?;
    claim
        .runner
        .report(claim.request(FINISHED, Value::Null), at + 1)?;
    claim.ledger["page_open"] = json!(true);
    claim.heartbeat(at + 2)?;
    let mut state = task(&app)?;
    assert_eq!(state["steers"][0]["delivery_route"], "nudge_withdrawn");
    assert_eq!(state["runner_approval"]["nudge_status"], "not_sent");
    assert_eq!(state["auto_nudge_retry"]["reserved"], false);
    crate::runner::prefer_heartbeat(&mut state)?;
    assert_ne!(state["steers"][0]["delivery_route"], "pending_steers");
    assert!(lease::next_steer(&state)?.is_none());
    run_tick(&app, at + 5_002)?;
    assert_eq!(task(&app)?["auto_nudge_count"], 1);
    claim.ledger["page_open"] = json!(false);
    claim.heartbeat(at + 5_003)?;
    run_tick(&app, at + 5_004)?;
    let retry = claim.runner.pull("reopened_retry", at + 5_005)?;
    assert_eq!(retry["message_seq"], 2);
    assert_eq!(task(&app)?["auto_nudge_count"], 2);
    Ok(())
}

#[test]
fn renewed_activity_before_a_nudge_permit_blocks_the_click() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let at = claim.claimed_at + 90_000;
    claim.expect_probe(at, claim.claimed_at)?;
    claim
        .runner
        .report(claim.request(FINISHED, Value::Null), at + 1)?;
    let request = claim.runner.pull("race_resume", at + 2)?;
    app.write(|tx| {
        let mut state = tx.require(&format!("task:{FIRST}"))?;
        state["progress"] = json!({"at":at+3,"summary":"已继续"});
        tx.save_task(&state)
    })?;
    let grant = begin(
        &app,
        &claim.runner.credentials,
        claim.runner.session_gen,
        &request,
        1,
        request["op_id"].as_str().unwrap(),
        at + 4,
    )?;
    assert_eq!(grant["permit_granted"], false);
    assert!(task(&app)?["runner_gates"]["1"]["send_permitted_at"].is_null());
    Ok(())
}

#[test]
fn superseded_finished_probe_does_not_queue_a_nudge() -> Result<()> {
    let (_root, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let at = claim.claimed_at + 90_000;
    claim.expect_probe(at, claim.claimed_at)?;
    let request = claim.request(FINISHED, Value::Null);
    steer(&app, 1, "human", at + 1)?;
    let before = task(&app)?;
    assert_eq!(claim.runner.report(request, at + 2)?["applied"], false);
    let state = task(&app)?;
    assert!(state["approval_probe_pending"].is_null());
    assert_eq!(state["runner_approval"], before["runner_approval"]);
    assert!(state["auto_nudge_count"].is_null());
    assert_eq!(state["steers"], before["steers"]);
    assert_eq!(state["steers"][0]["op_id"], "human");
    Ok(())
}

#[test]
fn a_real_heartbeat_consumes_the_pending_reminder_instead_of_reopening() -> Result<()> {
    let (_root, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let at = claim.claimed_at + 90_000;
    claim.expect_probe(at, claim.claimed_at)?;
    claim
        .runner
        .report(claim.request(FINISHED, Value::Null), at + 1)?;
    let token = "test_nudge_lease";
    app.write(|tx| {
        let mut state = tx.require(&format!("task:{FIRST}"))?;
        state["lease_hash"] = json!(crate::sha(token));
        tx.save_task(&state)
    })?;
    let heartbeat = || {
        lifecycle::call(
            &app,
            &json!({"principal_id":SLOT}),
            "heartbeat_task",
            &json!({"task_id":FIRST,"lease_token":token}),
            0,
        )
    };
    let first = heartbeat()?;
    assert_eq!(first["pending_steers"].as_array().unwrap().len(), 1);
    assert_eq!(heartbeat()?["pending_steers"], json!([]));
    assert_eq!(task(&app)?["steers"][0]["delivery_route"], "pending_steers");
    assert!(claim.runner.pull("after_heartbeat", at + 2)?.is_null());
    Ok(())
}

#[test]
fn nudge_timeout_cannot_reuse_the_original_permit_and_gets_one_retry() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let start = claim.claimed_at + 90_000;
    claim.expect_probe(start, claim.claimed_at)?;
    claim
        .runner
        .report(claim.request(FINISHED, Value::Null), start + 1)?;
    let dispatch = claim.runner.pull("timeout_nudge", start + 2)?;
    assert_eq!(dispatch["action_kind"], "follow_up");
    let timeout = task(&app)?["runner_gates"]["1"]["expires_at"]
        .as_u64()
        .unwrap()
        + 1;
    app.write(|tx| lease::tick(tx, &approval_policy(true), timeout))?;
    let state = task(&app)?;
    assert_eq!(state["runner_approval"]["nudge_status"], "not_sent");
    assert_eq!(state["auto_nudge_count"], 1);
    assert_eq!(state["auto_nudge_retry"]["reserved"], true);
    assert_ne!(state["steers"][0]["delivery_route"], "pending_steers");
    assert!(lease::next_steer(&state)?.is_none());
    let at = timeout + 5_000;
    claim.heartbeat(at - 1)?;
    run_tick(&app, at - 1)?;
    assert_eq!(task(&app)?["auto_nudge_count"], 1);
    run_tick(&app, at)?;
    let retry = claim.runner.pull("timeout_retry", at + 1)?;
    assert_eq!(retry["message_seq"], 2);
    assert_ne!(retry["op_id"], dispatch["op_id"]);
    let late = begin(
        &app,
        &claim.runner.credentials,
        claim.runner.session_gen,
        &dispatch,
        1,
        dispatch["op_id"].as_str().unwrap(),
        at + 2,
    )?;
    assert_eq!(late["permit_granted"], false);
    let again = task(&app)?["runner_gates"]["2"]["expires_at"]
        .as_u64()
        .unwrap();
    run_tick(&app, again)?;
    claim.heartbeat(again + 5_000)?;
    run_tick(&app, again + 5_001)?;
    let final_state = task(&app)?;
    assert_eq!(final_state["auto_nudge_count"], 2);
    assert!(lease::next_steer(&final_state)?.is_none());
    Ok(())
}

#[test]
fn new_activity_cancels_either_core_only_retry_path() -> Result<()> {
    for assigned in [true, false] {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let start = claim.claimed_at + 90_000;
        claim.expect_probe(start, claim.claimed_at)?;
        claim
            .runner
            .report(claim.request(FINISHED, Value::Null), start + 1)?;
        let failed = if assigned {
            claim.runner.pull("discarded_pull", start + 2)?;
            let expires = task(&app)?["runner_gates"]["1"]["expires_at"]
                .as_u64()
                .unwrap();
            run_tick(&app, expires)?;
            expires
        } else {
            claim.ledger["page_open"] = json!(true);
            claim.heartbeat(start + 2)?;
            start + 2
        };
        assert_eq!(task(&app)?["auto_nudge_retry"]["source_seq"], 1);
        app.write(|tx| {
            let mut current = tx.require(&format!("task:{FIRST}"))?;
            current["progress"] = json!({"at":failed + 1,"summary":"正在交付"});
            tx.save_task(&current)
        })?;
        claim.ledger["page_open"] = json!(false);
        claim.heartbeat(failed + 5_000)?;
        run_tick(&app, failed + 5_000)?;
        let cancelled = task(&app)?;
        assert!(cancelled["auto_nudge_retry"].is_null());
        assert_eq!(cancelled["auto_nudge_count"], 1);
        assert!(claim.runner.pull("no_retry", failed + 5_001)?.is_null());
    }
    Ok(())
}

fn pulled_nudge(claim: &mut ApprovalClaim<'_>) -> Result<(u64, Value)> {
    let issued = claim.claimed_at + 90_000;
    claim.expect_probe(issued, claim.claimed_at)?;
    assert_eq!(
        claim
            .runner
            .report(claim.request(FINISHED, Value::Null), issued + 1)?["applied"],
        true
    );
    let dispatch = claim.runner.pull("first_nudge", issued + 2)?;
    assert_eq!(dispatch["message_seq"], 1);
    Ok((issued + 3, dispatch))
}

fn fail_nudge(
    claim: &ApprovalClaim<'_>,
    dispatch: &Value,
    reason: &str,
    retryable: bool,
    at: u64,
) -> Result<Value> {
    let app = claim.runner.app;
    app.write(|tx| {
        lease::progress(
            tx,
            &claim.runner.credentials,
            serde_json::from_value(json!({
                "session_gen": claim.runner.session_gen,
                "task_id": FIRST,
                "lease_generation": dispatch["lease_generation"],
                "message_seq": dispatch["message_seq"],
                "op_id": dispatch["op_id"],
                "stage": "dispatch_failed",
                "reason_code": reason,
                "retryable": retryable,
                "page_open": if reason == "page_generating_busy" { json!(false) } else { Value::Null }
            }))?,
            at,
        )
    })
}

fn run_tick(app: &App, at: u64) -> Result<()> {
    app.write(|tx| lease::tick(tx, &approval_policy(true), at))
}

#[test]
fn confirmed_unsent_nudge_retries_once_after_cooldown_and_empty_slot() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let (failed, first) = pulled_nudge(&mut claim)?;
    fail_nudge(&claim, &first, "SLOT_NOT_AVAILABLE", true, failed)?;
    let original = task(&app)?;
    let due = failed + 5_000;
    assert_eq!(original["steers"][0]["delivery_route"], "nudge_withdrawn");
    assert_eq!(original["auto_nudge_retry"]["ready_at"], due);
    fail_nudge(&claim, &first, "SLOT_NOT_AVAILABLE", true, failed + 1)?;
    assert_eq!(task(&app)?, original);
    run_tick(&app, due - 1)?;
    assert_eq!(task(&app)?["auto_nudge_count"], 1);
    claim.ledger["message_seq"] = json!(1);
    claim.ledger["page_open"] = json!(true);
    claim.heartbeat(due)?;
    run_tick(&app, due)?;
    assert_eq!(task(&app)?["auto_nudge_count"], 1);
    claim.ledger["page_open"] = json!(false);
    claim.heartbeat(due + 1)?;
    run_tick(&app, due + 1)?;
    run_tick(&app, due + 2)?;
    let second = claim.runner.pull("second_nudge", due + 2)?;
    assert_eq!(second["task_id"], first["task_id"]);
    assert_eq!(second["lease_generation"], first["lease_generation"]);
    assert_eq!(second["message_seq"], 2);
    assert_ne!(second["op_id"], first["op_id"]);
    fail_nudge(&claim, &first, "SLOT_NOT_AVAILABLE", true, due + 3)?;
    fail_nudge(&claim, &second, "SLOT_NOT_AVAILABLE", true, due + 4)?;
    run_tick(&app, due + 5_004)?;
    let state = task(&app)?;
    assert_eq!(state["auto_nudge_count"], 2);
    assert_eq!(state["lease_expires_at"], original["lease_expires_at"]);
    assert_eq!(state["runner_approval"]["nudge_status"], "not_sent");
    assert!(lease::next_steer(&state)?.is_none());
    Ok(())
}

#[test]
fn queued_retry_outlasts_the_closed_page_gate_but_not_the_model_lease() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let (failed, first) = pulled_nudge(&mut claim)?;
    fail_nudge(&claim, &first, "SLOT_NOT_AVAILABLE", true, failed)?;
    let later = task(&app)?["runner_gates"]["1"]["expires_at"]
        .as_u64()
        .unwrap()
        + 1;
    claim.ledger["message_seq"] = json!(1);
    claim.ledger["page_open"] = json!(true);
    claim.heartbeat(later)?;
    run_tick(&app, later)?;
    assert_eq!(task(&app)?["auto_nudge_count"], 1);
    claim.ledger["page_open"] = json!(false);
    claim.heartbeat(later + 1)?;
    run_tick(&app, later + 1)?;
    assert_eq!(task(&app)?["auto_nudge_count"], 2);
    assert_eq!(
        claim.runner.pull("late_retry", later + 2)?["message_seq"],
        2
    );
    Ok(())
}

#[test]
fn only_known_prepermit_transients_can_arm_a_retry() -> Result<()> {
    for (reason, retryable, permitted) in [
        ("SLOT_NOT_AVAILABLE", false, false),
        ("SLOT_NOT_AVAILABLE", true, true),
        ("page_generating_busy", true, false),
        ("DISPATCH_ERROR", true, false),
        ("CHAT_URL_MISSING", true, false),
    ] {
        let (_directory, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let (failed, dispatch) = pulled_nudge(&mut claim)?;
        if permitted {
            assert_eq!(
                begin(
                    &app,
                    &claim.runner.credentials,
                    claim.runner.session_gen,
                    &dispatch,
                    1,
                    dispatch["op_id"].as_str().unwrap(),
                    failed,
                )?["permit_granted"],
                true
            );
        }
        fail_nudge(&claim, &dispatch, reason, retryable, failed + 1)?;
        run_tick(&app, failed + 5_001)?;
        let state = task(&app)?;
        assert_eq!(state["auto_nudge_count"], 1);
        assert!(state["auto_nudge_retry"].is_null());
        if permitted {
            assert_eq!(phase(&state), "unknown_needs_reconcile");
        }
    }
    Ok(())
}

#[test]
fn progress_messages_generation_changes_and_expiry_cancel_the_retry() -> Result<()> {
    for condition in ["progress", "message", "generation", "session", "expiry"] {
        let (_directory, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let (failed, dispatch) = pulled_nudge(&mut claim)?;
        fail_nudge(&claim, &dispatch, "SLOT_NOT_AVAILABLE", true, failed)?;
        app.write(|tx| {
            let mut state = tx.require(&format!("task:{FIRST}"))?;
            match condition {
                "progress" => state["progress"] = json!({"at": failed + 1}),
                "message" => state["message_seq"] = json!(2),
                "generation" => state["lease_generation"] = json!(2),
                "expiry" => state["lease_expires_at"] = json!(failed + 5_000),
                "session" => {
                    let key = format!("runner:{}", claim.runner.credentials.runner_id);
                    let mut runner = tx.require(&key)?;
                    runner["session_gen"] = json!(claim.runner.session_gen + 1);
                    tx.put(&key, &runner)?;
                }
                _ => unreachable!(),
            }
            tx.save_task(&state)
        })?;
        run_tick(&app, failed + 5_000)?;
        let state = task(&app)?;
        assert_eq!(state["auto_nudge_count"], 1, "{condition}");
        assert!(state["auto_nudge_retry"].is_null(), "{condition}");
    }
    Ok(())
}

#[test]
fn new_progress_after_retry_dispatch_still_denies_send_permission() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let (failed, dispatch) = pulled_nudge(&mut claim)?;
    fail_nudge(&claim, &dispatch, "SLOT_NOT_AVAILABLE", true, failed)?;
    let due = failed + 5_000;
    run_tick(&app, due)?;
    let retry = claim.runner.pull("retry_before_progress", due + 1)?;
    assert_eq!(retry["message_seq"], 2);
    app.write(|tx| {
        let mut state = tx.require(&format!("task:{FIRST}"))?;
        state["progress"] = json!({"at": due + 2});
        tx.save_task(&state)
    })?;
    assert_eq!(
        begin(
            &app,
            &claim.runner.credentials,
            claim.runner.session_gen,
            &retry,
            2,
            retry["op_id"].as_str().unwrap(),
            due + 3,
        )?["permit_granted"],
        false
    );
    run_tick(&app, due + 4)?;
    let state = task(&app)?;
    assert_eq!(state["steers"][1]["delivery_route"], "nudge_withdrawn");
    assert!(state["runner_gates"]["2"]["send_permitted_at"].is_null());
    Ok(())
}

#[test]
fn occupied_slot_blocks_a_late_report_without_counting_a_nudge() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let at = claim.claimed_at + 90_000;
    claim.expect_probe(at, claim.claimed_at)?;
    app.write(|tx| {
        let mut slot = presence::Slot::load(tx, SLOT)?;
        slot.holds.push(presence::PageHold {
            lease: crate::runner::LeaseRef {
                task_id: "another".to_owned(),
                lease_generation: 1,
            },
            open_requested: true,
            page_open: false,
            has_chat_url: false,
            release_notice: None,
            page_sequence: None,
        });
        slot.save(tx, SLOT)
    })?;
    claim.assert_unchanged(claim.request(FINISHED, Value::Null), at + 1)?;
    Ok(())
}

#[test]
fn tool_reports_keep_the_kind_but_cannot_add_tool_input() -> Result<()> {
    for outcome in ["waiting_approval", "auto_approved"] {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let at = claim.claimed_at + 90_000;
        claim.expect_probe(at, claim.claimed_at)?;
        let mut wrong = claim.request(outcome, json!(TOOL));
        wrong["detail"] = json!("do-not-record");
        assert!(claim.runner.report(wrong, at + 1).is_err());
        assert!(
            claim
                .runner
                .report(
                    claim.request(outcome, json!("superswarm_mcp_tool\n")),
                    at + 1
                )
                .is_err()
        );
        let before = task(&app)?;
        let state = claim.apply(outcome, json!(TOOL), at + 2)?;
        assert!(!state.to_string().contains("do-not-record"));
        for key in [
            "lease_expires_at",
            "runner_gates",
            "approval_auto_extensions",
        ] {
            assert_eq!(state[key], before[key]);
        }
        if outcome == "auto_approved" {
            assert_eq!(state["approval_auto_count"], 1);
            assert_eq!(state["last_approval_activity_at"], at + 2);
        } else {
            assert_eq!(state["approval_auto_count"], before["approval_auto_count"]);
            assert_eq!(
                state["last_approval_activity_at"],
                before["last_approval_activity_at"]
            );
        }
        assert!(state["auto_nudge_count"].is_null());
    }
    Ok(())
}
