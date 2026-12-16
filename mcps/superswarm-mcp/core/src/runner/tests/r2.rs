use super::*;
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use tower::ServiceExt;

fn fallback_busy(app: &App) -> Result<(Credentials, u64, Value, Credentials, u64)> {
    let (fallback, primary) = app.write(|tx| {
        spawn_task(tx, FIRST, START)?;
        Ok((
            pair(tx, "standby", "dev_fallback")?,
            pair(tx, "primary", "training")?,
        ))
    })?;
    let session = register(app, &fallback, "dev_fallback", "standby_boot", START)?;
    beat(app, &fallback, session, 1, START + 1, 0, json!([]))?;
    let assignment = pull(app, &fallback, session, "first", START + 2)?;
    assert_eq!(
        begin(
            app,
            &fallback,
            session,
            &assignment,
            0,
            "op_first",
            START + 3
        )?["permit_granted"],
        true
    );
    let live = ledger_entry(&assignment, true, true);
    beat(app, &fallback, session, 2, START + 4, 1, json!([live]))?;
    app.write(|tx| spawn_task(tx, "next", START + 5))?;
    let main_session = register(app, &primary, "training", "main_boot", START + 6)?;
    beat(app, &primary, main_session, 1, START + 7, 0, json!([]))?;
    Ok((fallback, session, assignment, primary, main_session))
}

#[tokio::test]
async fn offline_unknown_requires_explicit_reconciliation_before_takeover() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (fallback, old_session, original, primary, session) = fallback_busy(&app)?;
    app.write(|tx| lease::tick(tx, &policy(), START + 10_005))?;
    assert_eq!(phase(&task(&app)?), "send_permitted_unclaimed");
    assert!(pull(&app, &primary, session, "pending", START + 10_006)?.is_null());
    app.write(|tx| lease::tick(tx, &policy(), START + 20_003))?;
    beat(&app, &primary, session, 2, START + 20_004, 0, json!([]))?;
    assert_eq!(phase(&task(&app)?), "unknown_needs_reconcile");
    assert!(
        crate::local::call(&app, "swarm_release", &json!({"task_ids": [FIRST]}))
            .await
            .is_err()
    );
    assert!(pull(&app, &primary, session, "not_yet", START + 20_005)?.is_null());
    assert!(!app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.is_empty()))?);
    let released = crate::local::call(
        &app,
        "swarm_release",
        &json!({
            "task_ids": [FIRST], "force_reconcile": true
        }),
    )
    .await?;
    assert_eq!(released["tasks"][0]["released"], true);
    let next = pull(&app, &primary, session, "takeover", START + 20_006)?;
    assert_eq!(next["task_id"], "next");
    assert!(next["slot_fence_gen"].as_u64() > original["slot_fence_gen"].as_u64());
    assert_eq!(
        begin(&app, &primary, session, &next, 0, "op_next", START + 20_007)?["permit_granted"],
        true
    );
    let before = app.read(|tx| tx.require(&format!("runner_slot:{SLOT}")))?;
    let stale = ledger_entry(&original, true, true);
    assert_eq!(
        reconcile(&app, &fallback, old_session, stale.clone(), START + 20_008)?["actions"][0]["action"],
        "release_page"
    );
    let late = beat(
        &app,
        &fallback,
        old_session,
        3,
        START + 20_009,
        1,
        json!([stale]),
    )?;
    assert_eq!(late["release_pages"][0]["task_id"], FIRST);
    assert!(
        report(
            &app,
            &fallback,
            old_session,
            &original,
            0,
            "op_first",
            "reconcile_unknown",
            START + 20_010
        )
        .is_err()
    );
    assert!(pull(&app, &fallback, old_session, "first", START + 20_011)?.is_null());
    assert_eq!(
        app.read(|tx| tx.require(&format!("runner_slot:{SLOT}")))?,
        before
    );
    Ok(())
}

#[tokio::test]
async fn reap_only_after_matching_terminal_and_disconnection() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (fallback, _, original, primary, session) = fallback_busy(&app)?;
    authoritative_phase(&app, "claimed_by_model")?;
    beat(&app, &primary, session, 2, START + 10_005, 0, json!([]))?;
    app.write(|tx| lease::tick(tx, &policy(), START + 10_006))?;
    assert!(pull(&app, &primary, session, "claimed", START + 10_007)?.is_null());
    authoritative_phase(&app, "completed")?;
    register(
        &app,
        &fallback,
        "dev_fallback",
        "standby_boot",
        START + 10_008,
    )?;
    app.write(|tx| lease::tick(tx, &policy(), START + 10_009))?;
    assert!(!app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.is_empty()))?);
    assert!(pull(&app, &primary, session, "still_connecting", START + 10_010)?.is_null());
    let saved_slot = app.read(|tx| tx.require(&format!("runner_slot:{SLOT}")))?;
    beat(&app, &primary, session, 3, START + 20_009, 0, json!([]))?;
    for field in [
        "slot_fence_gen",
        "lease_generation",
        "active_owner_runner_id",
    ] {
        let mut mismatch = saved_slot.clone();
        match field {
            "lease_generation" => mismatch["holds"][0]["lease"]["lease_generation"] = json!(999),
            "slot_fence_gen" => mismatch[field] = json!(999),
            _ => mismatch[field] = json!("absent_runner"),
        }
        app.write(|tx| {
            tx.put(&format!("runner_slot:{SLOT}"), &mismatch)?;
            lease::tick(tx, &policy(), START + 20_010)
        })?;
        assert_eq!(
            app.read(|tx| tx.require(&format!("runner_slot:{SLOT}")))?,
            mismatch
        );
        assert!(pull(&app, &primary, session, "mismatch", START + 20_011)?.is_null());
    }
    app.write(|tx| {
        tx.put(&format!("runner_slot:{SLOT}"), &saved_slot)?;
        lease::tick(tx, &policy(), START + 20_012)
    })?;
    assert!(app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.is_empty()))?);
    app.write(|tx| {
        spawn_task(tx, "other_pending", START + 20_013)?;
        let mut other = tx.require("task:other_pending")?;
        other["runner_id"] = json!(fallback.runner_id);
        other["slot_id"] = json!("other_slot");
        other["internal_phase"] = json!("unknown_needs_reconcile");
        other["revision"] = json!(2);
        tx.save_task(&other)
    })?;
    assert!(pull(&app, &primary, session, "still_busy", START + 20_013)?.is_null());
    crate::local::call(
        &app,
        "swarm_release",
        &json!({
            "task_ids": ["other_pending"], "force_reconcile": true
        }),
    )
    .await?;
    let successor = pull(&app, &primary, session, "recovered", START + 20_015)?;
    assert_eq!(successor["task_id"], "next");
    assert!(successor["slot_fence_gen"].as_u64() > original["slot_fence_gen"].as_u64());
    Ok(())
}

fn pending_steer(app: &App) -> Result<(Credentials, u64, Value, Value)> {
    let (primary, session, assignment) = started(app)?;
    begin(
        app,
        &primary,
        session,
        &assignment,
        0,
        "op_first",
        START + 3,
    )?;
    authoritative_phase(app, "claimed_by_model")?;
    let mut entry = ledger_entry(&assignment, true, true);
    entry
        .as_object_mut()
        .expect("应有本地状态")
        .remove("has_chat_url");
    entry["has_local_chat_url"] = json!(true);
    beat(app, &primary, session, 2, START + 5, 1, json!([entry]))?;
    steer(app, 1, "op_second", START + 6)?;
    let response = beat(app, &primary, session, 3, START + 7, 1, json!([entry]))?;
    assert_eq!(response["steer_dispatches"][0]["message_seq"], 1);
    entry["message_seq"] = json!(1);
    entry["op_id"] = json!("op_second");
    Ok((primary, session, assignment, entry))
}

#[test]
fn same_boot_resumes_only_matching_unsent_message_once() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (primary, first, assignment, entry) = pending_steer(&app)?;
    let second = register(&app, &primary, "training", "boot_first", START + 8)?;
    let mut stale = entry.clone();
    stale["op_id"] = json!("wrong_operation");
    reconcile(&app, &primary, second, stale, START + 9)?;
    assert_eq!(task(&app)?["runner_gates"]["1"]["session_gen"], first);
    let response = reconcile(&app, &primary, second, entry.clone(), START + 10)?;
    assert_eq!(response["directives"][0]["action"], "wait_or_hold_page");
    let resumed = task(&app)?;
    assert_eq!(resumed["runner_gates"]["1"]["session_gen"], second);
    assert_eq!(resumed["runner_gates"]["0"]["session_gen"], first);
    reconcile(&app, &primary, second, entry.clone(), START + 11)?;
    assert_eq!(task(&app)?["revision"], resumed["revision"]);
    beat(&app, &primary, second, 1, START + 12, 1, json!([entry]))?;
    assert_eq!(
        begin(
            &app,
            &primary,
            first,
            &assignment,
            1,
            "op_second",
            START + 13
        )?["reason"],
        "session_superseded"
    );
    assert_eq!(
        begin(
            &app,
            &primary,
            second,
            &assignment,
            1,
            "op_second",
            START + 14
        )?["permit_granted"],
        true
    );
    assert_eq!(
        begin(
            &app,
            &primary,
            second,
            &assignment,
            1,
            "op_second",
            START + 15
        )?["permit_granted"],
        false
    );
    let after = reconcile(&app, &primary, second, entry, START + 20_012)?;
    assert_eq!(after["actions"][0]["action"], "inspect_readonly_chat_url");
    Ok(())
}

#[test]
fn different_boot_or_expired_gate_cannot_inherit_permission() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (primary, first, assignment, entry) = pending_steer(&app)?;
    let second = register(&app, &primary, "training", "different_boot", START + 8)?;
    reconcile(&app, &primary, second, entry.clone(), START + 9)?;
    assert_eq!(task(&app)?["runner_gates"]["1"]["session_gen"], first);
    beat(&app, &primary, second, 1, START + 10, 0, json!([]))?;
    assert_eq!(
        begin(
            &app,
            &primary,
            second,
            &assignment,
            1,
            "op_second",
            START + 11
        )?["permit_granted"],
        false
    );
    let expired = reconcile(&app, &primary, second, entry.clone(), START + 10_007)?;
    assert_eq!(expired["directives"][0]["action"], "release_page");
    app.write(|tx| lease::tick(tx, &policy(), START + 10_008))?;
    assert_eq!(
        reconcile(&app, &primary, second, entry, START + 10_009)?["actions"][0]["action"],
        "release_page"
    );
    assert_eq!(phase(&task(&app)?), "claimed_by_model");
    assert!(!app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.is_empty()))?);
    Ok(())
}

#[test]
fn unsent_settled_message_releases_only_its_page_not_the_cloud_task() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (primary, session, assignment, entry) = pending_steer(&app)?;
    report(
        &app,
        &primary,
        session,
        &assignment,
        1,
        "op_second",
        "dispatch_failed",
        START + 8,
    )?;
    let response = reconcile(&app, &primary, session, entry, START + 9)?;
    assert_eq!(response["directives"][0]["action"], "release_page");
    assert_eq!(response["directives"][0]["message_seq"], 1);
    assert_eq!(phase(&task(&app)?), "claimed_by_model");
    assert!(!app.read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.is_empty()))?);
    assert_eq!(
        begin(
            &app,
            &primary,
            session,
            &assignment,
            1,
            "op_second",
            START + 10
        )?["permit_granted"],
        false
    );
    Ok(())
}

#[test]
fn empty_pull_and_replay_run_in_read_only_transaction() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let primary = app.write(|tx| pair(tx, "primary", "training"))?;
    let session = register(&app, &primary, "training", "boot", START)?;
    beat(&app, &primary, session, 1, START + 1, 0, json!([]))?;
    let mut request: super::super::Pull = serde_json::from_value(json!({
        "session_gen": session, "request_id": "poll", "available_slot_ids": [SLOT], "wait_ms": 0
    }))?;
    let snapshot = app.read(|tx| tx.require("runner:primary"))?;
    let empty = app.read(|tx| lease::pull(tx, &primary, &request, &policy(), START + 2, true))?;
    assert_eq!(empty, Some(json!({"lease": null})));
    assert_eq!(app.read(|tx| tx.require("runner:primary"))?, snapshot);
    assert!(app.read(|tx| Ok(tx.scan("runner_pull:")?.is_empty()))?);
    app.write(|tx| spawn_task(tx, FIRST, START + 3))?;
    let first = pull(&app, &primary, session, "poll", START + 4)?;
    let repeat = app.read(|tx| lease::pull(tx, &primary, &request, &policy(), START + 5, true))?;
    assert!(repeat == Some(json!({"lease": first})));
    request.available_slot_ids = Some(Vec::new());
    let restricted =
        app.read(|tx| lease::pull(tx, &primary, &request, &policy(), START + 6, true))?;
    assert_eq!(restricted, Some(json!({"lease": null})));
    begin(&app, &primary, session, &first, 0, "op_first", START + 7)?;
    assert!(pull(&app, &primary, session, "poll", START + 8)?.is_null());
    assert_eq!(
        app.read(|tx| tx.require("runner:primary"))?["pull_receipt_count"],
        1
    );
    Ok(())
}

#[tokio::test]
async fn follow_up_download_accepts_legacy_size_but_rejects_conflicts() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let input = tempfile::tempdir()?;
    let source = input.path().join("follow_up.txt");
    std::fs::write(&source, b"fixture")?;
    let (mut primary, session, assignment) = started(&app)?;
    begin(
        &app,
        &primary,
        session,
        &assignment,
        0,
        "op_first",
        START + 3,
    )?;
    authoritative_phase(&app, "claimed_by_model")?;
    let synthetic = crate::uid("test_");
    primary.digest = sha(&synthetic);
    app.write(|tx| {
        let key = format!("device:{}", primary.runner_id);
        let mut device = tx.require(&key)?;
        device["hash"] = json!(primary.digest);
        tx.put(&key, &device)
    })?;
    let live = ledger_entry(&assignment, true, true);
    beat(&app, &primary, session, 2, crate::now(), 1, json!([live]))?;
    let sent = crate::local::call(
        &app,
        "swarm_send",
        &json!({
            "task_id": FIRST, "message": "补充材料", "attachments": [source],
            "delivery_mode": "reopen_page"
        }),
    )
    .await?;
    assert_eq!(sent["message_seq"], 1);
    let response = beat(&app, &primary, session, 3, crate::now(), 1, json!([live]))?;
    let offered = &response["steer_dispatches"][0]["fallback_attachments"][0];
    let path = crate::text(offered, "download_path")?;
    let generation = assignment["lease_generation"]
        .as_u64()
        .expect("应有租约代次");
    let request = |requested: u64| {
        Request::builder()
            .uri(path)
            .header("authorization", format!("Bearer {synthetic}"))
            .header("x-runner-id", primary.runner_id.as_str())
            .header("x-lease-generation", requested.to_string())
            .body(Body::empty())
    };
    let router: axum::Router = super::super::router().with_state(app.clone());
    let stale = router.clone().oneshot(request(generation + 1)?).await?;
    assert_eq!(stale.status(), StatusCode::NOT_FOUND);
    let baseline = task(&app)?;
    assert_eq!(baseline["inbox_manifest"][0]["total_bytes"], 7);
    for (field, value, expected) in [
        ("total_bytes", Value::Null, StatusCode::OK),
        ("total_bytes", json!(7), StatusCode::OK),
        ("total_bytes", json!(8), StatusCode::NOT_FOUND),
        ("total_bytes", json!("7"), StatusCode::NOT_FOUND),
        ("rel_path", json!("other.txt"), StatusCode::NOT_FOUND),
        ("sha256", json!(sha(b"other")), StatusCode::NOT_FOUND),
    ] {
        app.write(|tx| {
            let mut task = tx.require(&format!("task:{FIRST}"))?;
            let fallback = &mut task["steers"][0]["fallback_attachments"][0];
            *fallback = baseline["steers"][0]["fallback_attachments"][0].clone();
            if value.is_null() {
                fallback
                    .as_object_mut()
                    .expect("应有续聊附件")
                    .remove(field);
            } else {
                fallback[field] = value;
            }
            let revision = task["revision"].as_u64().expect("应有修订序号");
            task["revision"] = json!(revision + 1);
            tx.save_task(&task)
        })?;
        let download = router.clone().oneshot(request(generation)?).await?;
        assert_eq!(download.status(), expected);
        if expected == StatusCode::OK {
            assert_eq!(
                to_bytes(download.into_body(), 32).await?.as_ref(),
                b"fixture"
            );
        }
    }
    Ok(())
}
