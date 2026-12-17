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
fn reopening_without_model_activity_must_not_park_a_second_reminder() -> Result<()> {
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
    crate::runner::prefer_heartbeat(&mut state)?;
    assert_ne!(state["steers"][0]["delivery_route"], "pending_steers");
    assert!(lease::next_steer(&state)?.is_none());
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
fn stale_or_superseded_finished_probe_does_not_queue_a_nudge() -> Result<()> {
    let (_root, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let at = claim.claimed_at + 90_000;
    claim.expect_probe(at, claim.claimed_at)?;
    let request = claim.request(FINISHED, Value::Null);
    claim.assert_unchanged(request.clone(), at + 30_000)?;
    steer(&app, 1, "human", at + 1)?;
    claim.assert_unchanged(request, at + 2)?;
    let state = task(&app)?;
    assert!(state["auto_nudge_count"].is_null());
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
fn nudge_timeout_is_not_reported_as_sent_or_left_for_a_silent_model() -> Result<()> {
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
    assert_ne!(state["steers"][0]["delivery_route"], "pending_steers");
    assert!(lease::next_steer(&state)?.is_none());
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
