use std::collections::BTreeSet;
use std::slice::from_ref;

use super::*;
use crate::lifecycle;

use super::super::approval::PAGE_RESERVATION_MS;

mod manual;
mod nudge;
mod resilience;

struct ApprovalRunner<'app> {
    app: &'app App,
    credentials: Credentials,
    session_gen: u64,
    sequence: u64,
    slots: Vec<Value>,
}

fn approval_policy(early_close_verified: bool) -> Policy {
    Policy {
        early_close_verified,
        max_pages: 4,
        ..policy()
    }
}

fn slots(ids: &[&str]) -> Vec<Value> {
    ids.iter()
        .enumerate()
        .map(|(offset, id)| {
            json!({
                "slot_id": id, "provider": "gemini_web", "cdp_port": 19230 + offset,
                "state": "ready"
            })
        })
        .collect()
}

impl<'app> ApprovalRunner<'app> {
    fn single(app: &'app App) -> Result<(Self, Value)> {
        let (credentials, session_gen, assignment) = started(app)?;
        Ok((
            Self {
                app,
                credentials,
                session_gen,
                sequence: 1,
                slots: slots(&[SLOT]),
            },
            assignment,
        ))
    }

    fn with_slots(app: &'app App, runner_id: &str, slot_ids: &[&str]) -> Result<Self> {
        let credentials = app.write(|tx| {
            let credentials = pair(tx, runner_id, "training")?;
            let key = format!("device:{runner_id}");
            let mut device = tx.require(&key)?;
            device["slots"] = json!(slot_ids);
            tx.put(&key, &device)?;
            Ok(credentials)
        })?;
        let slots = slots(slot_ids);
        let policy = approval_policy(true);
        let registered = app.write(|tx| {
            presence::register(
                tx,
                &credentials,
                serde_json::from_value(json!({
                    "runner_id": runner_id, "machine_role": "training",
                    "boot_instance_id": "approval_boot", "max_browser_pages": policy.max_pages,
                    "protocol_version": "0.2", "slots": slots
                }))?,
                &policy,
                START,
            )
        })?;
        let mut runner = Self {
            app,
            credentials,
            session_gen: registered["session_gen"].as_u64().unwrap(),
            sequence: 0,
            slots,
        };
        runner.heartbeat(START + 1, &[], true)?;
        Ok(runner)
    }

    fn heartbeat(&mut self, at: u64, active_leases: &[Value], early_close: bool) -> Result<Value> {
        self.sequence += 1;
        let policy = approval_policy(early_close);
        let pages = active_leases
            .iter()
            .filter(|entry| entry["page_open"] == true)
            .count();
        self.app.write(|tx| {
            presence::heartbeat(
                tx,
                &self.credentials,
                serde_json::from_value(json!({
                    "session_gen": self.session_gen, "heartbeat_seq": self.sequence,
                    "avail_ram_mb": 4096, "mem_load_pct": 60, "admit_new_dispatch": true,
                    "slots": self.slots, "counters": {"browser_active_pages": pages},
                    "active_leases": active_leases
                }))?,
                &policy,
                at,
            )
        })
    }

    fn pull(&self, request_id: &str, at: u64) -> Result<Value> {
        pull(
            self.app,
            &self.credentials,
            self.session_gen,
            request_id,
            at,
        )
    }

    fn claim(&self, assignment: &Value, at: u64, lease_seconds: u64) -> Result<u64> {
        assert_eq!(
            begin(
                self.app,
                &self.credentials,
                self.session_gen,
                assignment,
                0,
                "op_first",
                at
            )?["permit_granted"],
            true
        );
        let response = lifecycle::call(
            self.app,
            &json!({"principal_id": assignment["slot_id"]}),
            "claim_task",
            &json!({
                "task_id": assignment["task_id"], "claim_token_hint": assignment["claim_token_hint"],
                "lease_seconds": lease_seconds
            }),
            0,
        )?;
        assert_eq!(response["lease_generation"], assignment["lease_generation"]);
        Ok(
            snapshot(self.app, assignment["task_id"].as_str().unwrap())?["claimed_at"]
                .as_u64()
                .unwrap(),
        )
    }

    fn report(&self, request: Value, at: u64) -> Result<Value> {
        let current = snapshot(self.app, request["task_id"].as_str().unwrap())?;
        let reference = current["approval_probe_pending"]["heartbeat_seq"]
            .as_u64()
            .map(|sequence| format!("probe:{sequence}"))
            .or_else(|| {
                let sequence = current["runner_last_dispatch_seq"].as_u64()?;
                current["runner_gates"][sequence.to_string().as_str()]["op_id"]
                    .as_str()
                    .map(|operation| format!("follow_up:{operation}"))
            });
        self.report_with_ref(request, reference.as_deref(), at)
    }

    fn report_with_ref(&self, request: Value, reference: Option<&str>, at: u64) -> Result<Value> {
        self.app.write(|tx| {
            crate::runner::approval::report(
                tx,
                &self.credentials,
                serde_json::from_value(request)?,
                reference,
                at,
            )
        })
    }
}

fn snapshot(app: &App, task_id: &str) -> Result<Value> {
    app.read(|tx| tx.require(&format!("task:{task_id}")))
}

fn probes(response: &Value) -> &[Value] {
    response
        .get("approval_probes")
        .map(|entries| entries.as_array().expect("巡检指令应为数组").as_slice())
        .unwrap_or_default()
}

struct ApprovalClaim<'app> {
    runner: ApprovalRunner<'app>,
    assignment: Value,
    ledger: Value,
    claimed_at: u64,
}

impl<'app> ApprovalClaim<'app> {
    fn single(app: &'app App, lease_seconds: u64) -> Result<Self> {
        let (runner, assignment) = ApprovalRunner::single(app)?;
        Self::new(runner, assignment, START + 3, lease_seconds)
    }

    fn new(
        runner: ApprovalRunner<'app>,
        assignment: Value,
        at: u64,
        lease_seconds: u64,
    ) -> Result<Self> {
        let claimed_at = runner.claim(&assignment, at, lease_seconds)?;
        let ledger = ledger_entry(&assignment, false, true);
        Ok(Self {
            runner,
            assignment,
            ledger,
            claimed_at,
        })
    }

    fn heartbeat(&mut self, at: u64) -> Result<Value> {
        self.runner.heartbeat(at, from_ref(&self.ledger), true)
    }

    fn expect_probe(&mut self, at: u64, last_activity: u64) -> Result<()> {
        let response = self.heartbeat(at)?;
        assert_eq!(
            probes(&response),
            &[json!({
                "task_id": FIRST, "slot_id": SLOT,
                "lease_generation": self.assignment["lease_generation"],
                "idle_sec": (at - last_activity) / 1000
            })]
        );
        let state = task(self.runner.app)?;
        assert_eq!(state["last_approval_probe_at"], at);
        assert_eq!(
            state["approval_probe_pending"],
            json!({
                "session_gen": self.runner.session_gen,
                "heartbeat_seq":self.runner.sequence,
                "first":state["runner_approval"].is_null(),
                "lease_generation": self.assignment["lease_generation"],
                "at": at, "message_seq": state["message_seq"]
            })
        );
        assert_eq!(lifecycle::last_activity_at(&state), Some(last_activity));
        assert_eq!(phase(&state), "claimed_by_model");
        Ok(())
    }

    fn request(&self, outcome: &str, kind: Value) -> Value {
        json!({
            "session_gen": self.runner.session_gen, "task_id": FIRST, "slot_id": SLOT,
            "lease_generation": self.assignment["lease_generation"],
            "outcome": outcome, "approval_kind": kind
        })
    }

    fn apply(&self, outcome: &str, kind: Value, at: u64) -> Result<Value> {
        assert_eq!(
            self.runner
                .report(self.request(outcome, kind.clone()), at)?["applied"],
            true
        );
        let state = task(self.runner.app)?;
        assert_eq!(
            state["runner_approval"],
            json!({
                "outcome": outcome, "approval_kind": kind, "at": at,
                "lease_generation": self.assignment["lease_generation"]
            })
        );
        assert_eq!(state["last_approval_probe_at"], at);
        assert!(state["approval_probe_pending"].is_null());
        assert_eq!(phase(&state), "claimed_by_model");
        Ok(state)
    }

    fn assert_unchanged(&self, request: Value, at: u64) -> Result<()> {
        let before = task(self.runner.app)?;
        let _response = self.runner.report(request, at);
        assert_eq!(task(self.runner.app)?, before);
        Ok(())
    }
}

#[test]
fn approval_probe_observes_initial_silence_and_three_backoffs() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let claimed_at = claim.claimed_at;
    let before = task(&app)?;
    let first = claimed_at + 90_000;
    assert!(probes(&claim.heartbeat(first - 1)?).is_empty());
    assert!(task(&app)?["approval_probe_pending"].is_null());
    claim.expect_probe(first, claimed_at)?;
    assert!(probes(&claim.heartbeat(first + 5_000)?).is_empty());

    let waiting_at = first + 6_000;
    let waiting = claim.apply("waiting_approval", json!("other_confirmation"), waiting_at)?;
    assert_eq!(lifecycle::last_activity_at(&waiting), Some(claimed_at));
    assert!(waiting["last_approval_activity_at"].is_null());
    assert_eq!(waiting["lease_expires_at"], before["lease_expires_at"]);
    let waiting_due = waiting_at + 300_000;
    assert!(probes(&claim.heartbeat(waiting_due - 1)?).is_empty());
    claim.expect_probe(waiting_due, claimed_at)?;

    let clear_at = waiting_due + 1_000;
    let cleared = claim.apply("clear", Value::Null, clear_at)?;
    assert_eq!(lifecycle::last_activity_at(&cleared), Some(claimed_at));
    assert!(cleared["last_approval_activity_at"].is_null());
    assert_eq!(cleared["lease_expires_at"], before["lease_expires_at"]);
    let clear_due = clear_at + 180_000;
    assert!(probes(&claim.heartbeat(clear_due - 1)?).is_empty());
    claim.expect_probe(clear_due, claimed_at)?;

    let auto_at = clear_due + 1_000;
    let auto = claim.apply("auto_approved", json!("sandbox_run_command"), auto_at)?;
    assert_eq!(auto["approval_auto_count"], 1);
    assert_eq!(
        auto["approval_auto_extensions"]
            .as_u64()
            .unwrap_or_default(),
        0
    );
    assert_eq!(auto["lease_expires_at"], before["lease_expires_at"]);
    assert_eq!(auto["lease_hash"], before["lease_hash"]);
    assert_eq!(auto["last_approval_activity_at"], auto_at);
    assert_eq!(
        auto["approval_activity_generation"],
        auto["lease_generation"]
    );
    assert_eq!(lifecycle::last_activity_at(&auto), Some(auto_at));
    let mut next_generation = auto.clone();
    next_generation["lease_generation"] = json!(auto["lease_generation"].as_u64().unwrap() + 1);
    assert_eq!(
        lifecycle::last_activity_at(&next_generation),
        Some(claimed_at)
    );

    let auto_due = auto_at + 90_000;
    assert!(probes(&claim.heartbeat(auto_due - 1)?).is_empty());
    claim.expect_probe(auto_due, auto_at)?;
    Ok(())
}

#[test]
fn approval_report_requires_current_lease_session_slot_and_one_probe() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (mut runner, old_assignment) = ApprovalRunner::single(&app)?;
    let old_session = runner.session_gen;
    runner.session_gen = register(
        &app,
        &runner.credentials,
        "training",
        "approval_reboot",
        START + 3,
    )?;
    runner.sequence = 0;
    runner.heartbeat(START + 4, &[], true)?;
    let assignment = runner.pull("approval_reassigned", START + 5)?;
    assert_eq!(assignment["task_id"], FIRST);
    assert_ne!(
        assignment["lease_generation"],
        old_assignment["lease_generation"]
    );
    let mut claim = ApprovalClaim::new(runner, assignment, START + 6, 1800)?;
    let claimed_at = claim.claimed_at;
    let due = claimed_at + 90_000;
    let valid = claim.request("auto_approved", json!("sandbox_run_command"));
    assert!(probes(&claim.heartbeat(due - 1)?).is_empty());
    claim.assert_unchanged(valid.clone(), due - 1)?;
    claim.expect_probe(due, claimed_at)?;
    for (key, value) in [
        ("session_gen", json!(old_session)),
        (
            "lease_generation",
            old_assignment["lease_generation"].clone(),
        ),
        ("slot_id", json!("foreign_slot")),
    ] {
        let mut wrong = valid.clone();
        wrong[key] = value;
        claim.assert_unchanged(wrong, due + 1)?;
    }
    let before = task(&app)?;
    for (outcome, kind) in [
        ("auto_approved", json!("other_confirmation")),
        ("clear", json!("sandbox_run_command")),
        ("waiting_approval", Value::Null),
    ] {
        assert!(
            claim
                .runner
                .report(claim.request(outcome, kind), due + 1)
                .is_err()
        );
        assert_eq!(task(&app)?, before);
    }
    claim.apply("auto_approved", json!("sandbox_run_command"), due + 2)?;
    claim.assert_unchanged(valid, due + 3)?;
    Ok(())
}

#[test]
fn in_flight_probe_holds_the_slot_for_new_dispatch_until_clear_or_timeout() -> Result<()> {
    for clear in [true, false] {
        let (_directory, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 1800)?;
        let first = claim.claimed_at + 90_000;
        claim.expect_probe(first, claim.claimed_at)?;
        app.write(|tx| {
            spawn_task(tx, "next-task", first + 1)?;
            let mut account = tx.require(&format!("acct:{SLOT}"))?;
            account["hard_cap"] = json!(2);
            tx.put(&format!("acct:{SLOT}"), &account)
        })?;
        let next = |claim: &ApprovalClaim, request: &str, at| {
            app.write(|tx| {
                let query = json!({"session_gen":claim.runner.session_gen,
                    "request_id":request,"wait_seconds":0});
                lease::pull(
                    tx,
                    &claim.runner.credentials,
                    &serde_json::from_value(query)?,
                    &approval_policy(true),
                    at,
                    true,
                )
            })
        };
        assert!(next(&claim, "during", first + 2)?.unwrap()["lease"].is_null());
        if clear {
            claim.apply("clear", Value::Null, first + 3)?;
        } else {
            let last_in_window = first + PAGE_RESERVATION_MS - 1;
            claim.heartbeat(last_in_window)?;
            assert!(next(&claim, "still_during", last_in_window)?.unwrap()["lease"].is_null());
            claim.heartbeat(first + PAGE_RESERVATION_MS)?;
        }
        let after = if clear {
            first + 4
        } else {
            first + PAGE_RESERVATION_MS
        };
        let assignment = next(&claim, "after", after)?;
        assert_eq!(assignment.unwrap()["lease"]["task_id"], "next-task");
    }
    Ok(())
}

#[test]
fn slow_probe_report_and_page_reservation_use_the_same_deadline() -> Result<()> {
    for (outcome, kind) in [
        ("clear", Value::Null),
        ("waiting_approval", json!("other_confirmation")),
        ("auto_approved", json!("sandbox_run_command")),
        ("finished_without_complete", Value::Null),
    ] {
        for elapsed in [PAGE_RESERVATION_MS - 1, PAGE_RESERVATION_MS] {
            let (_directory, app) = crate::test_app()?;
            let mut claim = ApprovalClaim::single(&app, 1800)?;
            let issued = claim.claimed_at + 90_000;
            claim.expect_probe(issued, claim.claimed_at)?;
            let request = claim.request(outcome, kind.clone());
            let at = issued + elapsed;
            claim.heartbeat(at - 1)?;
            let before = task(&app)?;
            assert_eq!(
                claim.runner.report(request, at)?["applied"],
                elapsed < PAGE_RESERVATION_MS
            );
            if elapsed < PAGE_RESERVATION_MS {
                assert!(task(&app)?["approval_probe_pending"].is_null());
            } else {
                assert_eq!(task(&app)?, before);
            }
        }
    }
    Ok(())
}

#[test]
fn busy_follow_up_allows_a_probe_after_settlement_without_forging_activity() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let claimed = claim.claimed_at;
    let due = claimed + 90_000;
    claim.heartbeat(due - 3)?;
    steer(&app, 1, "busy_follow_up", due - 2)?;
    let follow = claim.runner.pull("busy_follow_up_pull", due - 1)?;
    assert_eq!(follow["message_seq"], 1);
    assert_eq!(claim.ledger["message_seq"], 0);
    assert!(probes(&claim.heartbeat(due)?).is_empty());
    app.write(|tx| {
        lease::progress(
            tx,
            &claim.runner.credentials,
            serde_json::from_value(json!({
                "session_gen":claim.runner.session_gen, "task_id":FIRST,
                "lease_generation":follow["lease_generation"], "message_seq":1,
                "op_id":"busy_follow_up", "phase":"dispatch_failed",
                "reason_code":"page_generating_busy", "retryable":true, "page_open":false
            }))?,
            due + 1,
        )
    })?;
    let before = task(&app)?;
    assert_eq!(before["steers"][0]["delivery_route"], "pending_steers");
    assert_eq!(before["runner_last_dispatch_seq"], 1);
    claim.expect_probe(due + 2, claimed)?;
    let after = task(&app)?;
    assert_eq!(after["steers"], before["steers"]);
    assert_eq!(after["runner_gates"], before["runner_gates"]);
    assert_eq!(after["lease_expires_at"], before["lease_expires_at"]);
    Ok(())
}

#[test]
fn approval_probe_is_fenced_by_follow_up_and_its_report_does_not_permit_send() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let claimed_at = claim.claimed_at;
    let first = claimed_at + 90_000;
    claim.expect_probe(first, claimed_at)?;
    let old_reference = format!("probe:{}", claim.runner.sequence);
    steer(&app, 1, "approval_follow_up", first + 1)?;
    let clear = claim.request("clear", Value::Null);
    let mut expected_after_release = task(&app)?;
    expected_after_release["approval_probe_pending"] = Value::Null;
    assert_eq!(
        claim.runner.report(clear.clone(), first + 2)?["applied"],
        false
    );
    assert_eq!(task(&app)?, expected_after_release);

    let next_due = first + 180_000;
    assert!(probes(&claim.heartbeat(next_due - 1)?).is_empty());
    let follow_up = claim.runner.pull("approval_follow_up_pull", next_due - 1)?;
    assert_eq!(follow_up["action_kind"], "follow_up");
    assert_eq!(follow_up["message_seq"], 1);
    assert_eq!(
        follow_up["lease_generation"],
        claim.assignment["lease_generation"]
    );
    claim.ledger["message_seq"] = json!(1);
    assert!(probes(&claim.heartbeat(next_due)?).is_empty());
    let before = task(&app)?;
    assert!(before["approval_probe_pending"].is_null());
    let late = claim.request("auto_approved", json!("sandbox_run_command"));
    for reference in [None, Some(old_reference.as_str()), Some("follow_up:other")] {
        let reply = claim
            .runner
            .report_with_ref(late.clone(), reference, next_due + 1)?;
        assert_eq!(reply["applied"], false);
        assert_eq!(task(&app)?, before);
    }
    let cleared = claim.apply("clear", Value::Null, next_due + 1)?;
    assert_eq!(cleared["runner_gates"], before["runner_gates"]);
    assert_eq!(cleared["lease_expires_at"], before["lease_expires_at"]);
    assert_eq!(lifecycle::last_activity_at(&cleared), Some(claimed_at));
    claim.assert_unchanged(clear, next_due + 2)?;
    Ok(())
}

#[test]
fn old_probe_cannot_consume_another_probe_in_the_same_lease() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 1800)?;
    let claimed = claim.claimed_at;
    let first = claimed + 90_000;
    claim.expect_probe(first, claimed)?;
    let old = format!("probe:{}", claim.runner.sequence);
    claim.apply("clear", Value::Null, first + 1)?;
    let second = first + 180_001;
    claim.expect_probe(second, claimed)?;
    let before = task(&app)?;
    let late = claim.request("auto_approved", json!("sandbox_run_command"));
    for reference in [Some(old.as_str()), None, Some("follow_up:fake")] {
        let reply = claim
            .runner
            .report_with_ref(late.clone(), reference, second + 1)?;
        assert_eq!(reply["applied"], false);
        assert_eq!(task(&app)?, before);
    }
    claim.apply("waiting_approval", json!("other_confirmation"), second + 2)?;
    Ok(())
}

#[tokio::test]
async fn cloud_tool_route_checks_kind_and_applies_each_probe_once() -> Result<()> {
    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use tower::ServiceExt;

    for outcome in ["waiting_approval", "auto_approved"] {
        let (_dir, app) = crate::test_app()?;
        let mut claim = ApprovalClaim::single(&app, 180)?;
        let runner_id = &claim.runner.credentials.runner_id;
        let secret = token();
        claim.runner.credentials.digest = sha(&secret);
        let at = crate::now();
        let mut state = task(&app)?;
        state["claimed_at"] = json!(at - 91_000);
        state["last_heartbeat_at"] = json!(at - 91_000);
        state["lease_expires_at"] = json!(at + 89_000);
        app.write(|tx| {
            let key = format!("device:{runner_id}");
            let mut device = tx.require(&key)?;
            device["hash"] = json!(claim.runner.credentials.digest);
            tx.put(&key, &device)?;
            tx.save_task(&state)
        })?;
        claim.expect_probe(at, at - 91_000)?;
        let before = task(&app)?;
        let service = crate::runner::router().with_state(app.clone());
        for (kind, status, applied) in [
            ("cloud_tool_action\n", StatusCode::BAD_REQUEST, None),
            ("unknown_tool", StatusCode::BAD_REQUEST, None),
            ("cloud_tool_action", StatusCode::OK, Some(true)),
            ("cloud_tool_action", StatusCode::OK, Some(false)),
        ] {
            let request = Request::post("/runner/v1/approval_report")
                .header("authorization", format!("Bearer {secret}"))
                .header("content-type", "application/json")
                .header("x-runner-id", &claim.runner.credentials.runner_id)
                .header("x-approval-ref", format!("probe:{}", claim.runner.sequence))
                .body(Body::from(claim.request(outcome, json!(kind)).to_string()))?;
            let response = service.clone().oneshot(request).await?;
            assert_eq!(response.status(), status);
            let body: Value = serde_json::from_slice(&to_bytes(response.into_body(), 4096).await?)?;
            if let Some(applied) = applied {
                assert_eq!(body, json!({"ok":true,"applied":applied}));
            } else {
                assert_eq!(body["error"]["code"], "INVALID_REQUEST");
                assert_eq!(task(&app)?, before);
            }
        }
        let after = task(&app)?;
        assert_eq!(
            after["runner_approval"]["approval_kind"],
            "cloud_tool_action"
        );
        assert_eq!(after["runner_approval"]["outcome"], outcome);
        assert_eq!(phase(&after), "claimed_by_model");
        if outcome == "auto_approved" {
            let observed = after["runner_approval"]["at"].as_u64().unwrap();
            assert_eq!(after["approval_auto_count"], 1);
            assert_eq!(after["approval_auto_extensions"], 1);
            assert_eq!(after["lease_expires_at"], observed + 120_000);
            assert_eq!(lifecycle::last_activity_at(&after), Some(observed));
        } else {
            assert_eq!(after["lease_expires_at"], before["lease_expires_at"]);
            assert_eq!(after["approval_auto_count"], before["approval_auto_count"]);
            assert_eq!(lifecycle::last_activity_at(&after), Some(at - 91_000));
        }
    }
    Ok(())
}

#[test]
fn approval_auto_report_extends_at_most_three_times() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 95)?;
    let mut last_activity = claim.claimed_at;
    for (index, kind) in [
        "sandbox_run_command",
        "superswarm_mcp_tool",
        "cloud_tool_action",
        "cloud_tool_action",
    ]
    .into_iter()
    .enumerate()
    {
        let count = index as u64 + 1;
        let previous_deadline = task(&app)?["lease_expires_at"].as_u64().unwrap();
        let at = previous_deadline - 1_000;
        claim.expect_probe(at, last_activity)?;
        let after = claim.apply("auto_approved", json!(kind), at)?;
        assert_eq!(after["approval_auto_count"], count);
        assert_eq!(after["approval_auto_extensions"], count.min(3));
        let deadline = after["lease_expires_at"].as_u64().unwrap();
        if count <= 3 {
            assert!(deadline >= at + 120_000);
        } else {
            assert_eq!(deadline, previous_deadline);
        }
        assert_eq!(lifecycle::last_activity_at(&after), Some(at));
        last_activity = at;
    }
    Ok(())
}

#[test]
fn approval_report_cannot_revive_a_lease_at_its_deadline() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut claim = ApprovalClaim::single(&app, 95)?;
    let claimed_at = claim.claimed_at;
    let expires = task(&app)?["lease_expires_at"].as_u64().unwrap();
    claim.expect_probe(claimed_at + 90_000, claimed_at)?;
    claim.assert_unchanged(
        claim.request("auto_approved", json!("sandbox_run_command")),
        expires,
    )?;
    assert!(lifecycle::lease_elapsed(&task(&app)?, expires));
    assert!(probes(&claim.heartbeat(expires)?).is_empty());
    Ok(())
}

fn claim_on_slot(
    runner: &ApprovalRunner<'_>,
    task_id: &str,
    slot_id: &str,
    mode: &str,
    at: u64,
) -> Result<(u64, Value)> {
    runner.app.write(|tx| {
        spawn_task(tx, task_id, at)?;
        let mut account = tx.require(&format!("acct:{SLOT}"))?;
        account["principal_id"] = json!(slot_id);
        tx.put(&format!("acct:{slot_id}"), &account)?;
        let mut task = tx.require(&format!("task:{task_id}"))?;
        task["slot_id"] = json!(slot_id);
        task["mode"] = json!(mode);
        tx.save_task(&task)
    })?;
    let assignment = runner.pull(task_id, at)?;
    assert_eq!(assignment["task_id"], task_id);
    let at = runner.claim(&assignment, at, 1800)?;
    let mut entry = ledger_entry(&assignment, false, true);
    entry["slot_id"] = json!(slot_id);
    Ok((at, entry))
}

#[test]
fn approval_probe_caps_each_heartbeat_and_keeps_slots_and_runners_separate() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let slot_ids = [
        SLOT,
        "slot_two",
        "slot_three",
        "slot_open",
        "slot_no_url",
        "slot_chat",
    ];
    let mut runner = ApprovalRunner::with_slots(&app, "approval_primary", &slot_ids)?;
    let mut entries = Vec::new();
    let mut last_claim = START + 2;
    for (slot_id, task_id, mode) in [
        (SLOT, "approval_first", "task"),
        ("slot_two", "approval_second", "task"),
        ("slot_three", "approval_third", "task"),
        ("slot_open", "approval_open", "task"),
        ("slot_no_url", "approval_no_url", "task"),
        ("slot_chat", "approval_chat", "chat"),
    ] {
        let (at, entry) = claim_on_slot(&runner, task_id, slot_id, mode, last_claim)?;
        last_claim = at;
        entries.push(entry);
        runner.heartbeat(at, &entries, true)?;
    }
    let mut peer = ApprovalRunner::with_slots(&app, "approval_peer", &["slot_peer"])?;
    let (peer_claim, peer_entry) =
        claim_on_slot(&peer, "approval_peer_task", "slot_peer", "task", START + 2)?;
    entries[3]["page_open"] = json!(true);
    entries[4]["has_chat_url"] = json!(false);

    let due = last_claim.max(peer_claim) + 90_000;
    assert!(probes(&runner.heartbeat(due, &entries, false)?).is_empty());
    let mut remaining = BTreeSet::from(["approval_first", "approval_second", "approval_third"]);
    for (at, count) in [(due, 2), (due + 1, 1)] {
        let reply = runner.heartbeat(at, &entries, true)?;
        assert_eq!(probes(&reply).len(), count);
        for probe in probes(&reply) {
            let task_id = probe["task_id"].as_str().unwrap();
            assert!(
                remaining.remove(task_id),
                "unexpected approval probe: {probe}"
            );
            let state = snapshot(&app, task_id)?;
            assert_eq!(probe["slot_id"], state["slot_id"]);
            assert_eq!(probe["lease_generation"], state["lease_generation"]);
            assert_eq!(
                state["approval_probe_pending"]["session_gen"],
                runner.session_gen
            );
        }
    }
    assert!(remaining.is_empty());
    for task_id in [
        "approval_open",
        "approval_no_url",
        "approval_chat",
        "approval_peer_task",
    ] {
        assert!(snapshot(&app, task_id)?["approval_probe_pending"].is_null());
    }
    let reply = peer.heartbeat(due + 2, from_ref(&peer_entry), true)?;
    assert_eq!(probes(&reply).len(), 1);
    assert_eq!(probes(&reply)[0]["task_id"], "approval_peer_task");
    assert_eq!(probes(&reply)[0]["slot_id"], "slot_peer");
    Ok(())
}
