use anyhow::Result;
use serde_json::{Value, json};

use crate::{App, Tx, phase, sha, token};

use super::{Credentials, Policy, lease, presence};

mod approval;
mod dispatch;
mod gemini_compat;
mod many;
mod quota;
mod r2;
mod recovery;

const START: u64 = 1_000_000;
const SLOT: &str = "slot_fixture";
const FIRST: &str = "task_fixture";

#[test]
fn restrict_pulls_and_accept_runner_reconcile_fields() -> Result<()> {
    let (_dir, app) = crate::test_app()?;
    let credentials = app.write(|tx| {
        spawn_task(tx, FIRST, START)?;
        pair(tx, "primary", "training")
    })?;
    let generation = register(&app, &credentials, "training", "boot", START + 1)?;
    beat(&app, &credentials, generation, 1, START + 2, 0, json!([]))?;
    let response=app.write(|tx|lease::pull(tx,&credentials,&serde_json::from_value(json!({
        "runner_id":"primary","session_gen":generation,"request_id":"none","available_slot_ids":[],"wait_ms":0
    }))?,&policy(),START+3,true))?;
    assert!(response.unwrap()["lease"].is_null());
    let assignment = pull(&app, &credentials, generation, "yes", START + 4)?;
    assert_eq!(assignment["task_id"], FIRST);
    let response=app.write(|tx|lease::reconcile(tx,&credentials,serde_json::from_value(json!({
        "session_gen":generation,"items":[{"task_id":FIRST,"slot_id":SLOT,"lease_generation":assignment["lease_generation"],
        "message_seq":0,"has_local_chat_url":true,"page_open":true}]
    }))?,START+5))?;
    assert_eq!(response["directives"], response["actions"]);
    assert_eq!(response["directives"][0]["task_id"], FIRST);
    Ok(())
}

fn policy() -> Policy {
    Policy {
        heartbeat_sec: 2,
        offline_sec: 10,
        lease_sec: 10,
        grace_sec: 20,
        max_pages: 2,
        early_close_verified: false,
    }
}

fn pair(tx: &mut Tx<'_>, runner_id: &str, role: &str) -> Result<Credentials> {
    let digest = sha(token());
    tx.put(
        &format!("device:{runner_id}"),
        &json!({
            "hash": digest, "slots": [SLOT], "machine_role": role, "enabled": true
        }),
    )?;
    Ok(Credentials {
        runner_id: runner_id.to_owned(),
        digest,
    })
}

fn spawn_task(tx: &mut Tx<'_>, task_id: &str, at: u64) -> Result<()> {
    tx.put(
        &format!("acct:{SLOT}"),
        &json!({
            "principal_id": SLOT, "provider": "gemini_web", "queue": "fixture",
            "enabled": true, "scopes": ["read", "work", "subscribe"],
            "soft_cap": 1, "hard_cap": 1, "cooldown_until": 0
        }),
    )?;
    tx.save_task(&json!({
        "id": task_id, "task_id": task_id, "provider": "gemini_web", "slot_id": SLOT,
        "queue": "fixture", "name": task_id, "model": "carbon", "mode": "task",
        "prompt": "测试", "instructions": "", "created_at": at, "revision": 1,
        "internal_phase": "queued", "status": "queued", "lease_generation": 0,
        "message_seq": 0, "steers": [], "inbox_manifest": [], "manifest": []
    }))
}

fn register(app: &App, credentials: &Credentials, role: &str, boot: &str, at: u64) -> Result<u64> {
    register_with_capabilities(app, credentials, role, boot, at, None)
}

fn register_with_capabilities(
    app: &App,
    credentials: &Credentials,
    role: &str,
    boot: &str,
    at: u64,
    capabilities: Option<Value>,
) -> Result<u64> {
    let mut request = json!({
        "runner_id": credentials.runner_id, "machine_role": role, "boot_instance_id": boot,
        "max_browser_pages": 2, "protocol_version": "0.2",
        "slots": [{"slot_id": SLOT, "provider": "gemini_web", "cdp_port": 19230, "state": "ready"}]
    });
    if let Some(capabilities) = capabilities {
        request["capabilities"] = capabilities;
    }
    let response = app.write(|tx| {
        presence::register(
            tx,
            credentials,
            serde_json::from_value(request)?,
            &policy(),
            at,
        )
    })?;
    Ok(response["session_gen"].as_u64().expect("应有会话代次"))
}

fn beat(
    app: &App,
    credentials: &Credentials,
    generation: u64,
    sequence: u64,
    at: u64,
    pages: u64,
    active_leases: Value,
) -> Result<Value> {
    app.write(|tx| presence::heartbeat(tx, credentials, serde_json::from_value(json!({
        "session_gen": generation, "heartbeat_seq": sequence, "avail_ram_mb": 4096,
        "mem_load_pct": 60, "admit_new_dispatch": true, "counters": {"browser_active_pages": pages},
        "slots": [{"slot_id": SLOT, "state": if pages > 0 { "busy" } else { "ready" }}],
        "active_leases": active_leases
    }))?, &policy(), at))
}

fn pull(
    app: &App,
    credentials: &Credentials,
    generation: u64,
    request_id: &str,
    at: u64,
) -> Result<Value> {
    let response = app.write(|tx| {
        lease::pull(
            tx,
            credentials,
            &serde_json::from_value(json!({
                "session_gen": generation, "request_id": request_id, "wait_seconds": 0
            }))?,
            &policy(),
            at,
            true,
        )
    })?;
    Ok(response.expect("有限轮询应已结束")["lease"].clone())
}

fn begin(
    app: &App,
    credentials: &Credentials,
    generation: u64,
    assignment: &Value,
    sequence: u64,
    op_id: &str,
    at: u64,
) -> Result<Value> {
    app.write(|tx| lease::begin(tx, credentials, serde_json::from_value(json!({
        "runner_id": credentials.runner_id, "session_gen": generation,
        "slot_id": assignment["slot_id"], "slot_fence_gen": assignment["slot_fence_gen"],
        "task_id": assignment["task_id"], "lease_generation": assignment["lease_generation"],
        "message_seq": sequence, "op_id": op_id
    }))?, at))
}

fn report(
    app: &App,
    credentials: &Credentials,
    generation: u64,
    assignment: &Value,
    sequence: u64,
    op_id: &str,
    stage: &str,
    at: u64,
) -> Result<Value> {
    app.write(|tx| {
        lease::progress(
            tx,
            credentials,
            serde_json::from_value(json!({
                "session_gen": generation, "task_id": assignment["task_id"],
                "lease_generation": assignment["lease_generation"], "message_seq": sequence,
                "op_id": op_id, "stage": stage
            }))?,
            at,
        )
    })
}

fn ledger_entry(assignment: &Value, open: bool, has_chat_url: bool) -> Value {
    json!({
        "task_id": assignment["task_id"], "lease_generation": assignment["lease_generation"],
        "slot_id": SLOT, "slot_fence_gen": assignment["slot_fence_gen"],
        "message_seq": 0, "op_id": "op_first", "page_open": open, "has_chat_url": has_chat_url
    })
}

fn reconcile(
    app: &App,
    credentials: &Credentials,
    generation: u64,
    entry: Value,
    at: u64,
) -> Result<Value> {
    app.write(|tx| {
        lease::reconcile(
            tx,
            credentials,
            serde_json::from_value(json!({
                "session_gen": generation, "entries": [entry]
            }))?,
            at,
        )
    })
}

fn task(app: &App) -> Result<Value> {
    app.read(|tx| tx.require(&format!("task:{FIRST}")))
}

fn authoritative_phase(app: &App, next: &str) -> Result<()> {
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{FIRST}"))?;
        task["internal_phase"] = json!(next);
        let revision = task["revision"].as_u64().expect("应有修订序号");
        task["revision"] = json!(revision + 1);
        if next == "claimed_by_model" {
            task["claimed_at"] = json!(START + 4);
        } else if next == "completed" {
            task["completed_at"] = json!(START + 5);
            task["result_id"] = json!("result_fixture");
            task["result"] = json!({"summary": "原结果"});
        }
        tx.save_task(&task)
    })
}

fn steer(app: &App, sequence: u64, op_id: &str, at: u64) -> Result<()> {
    app.write(|tx| {
        let mut task = tx.require(&format!("task:{FIRST}"))?;
        lease::check_follow_up(tx, &task, at)?;
        task["message_seq"] = json!(sequence);
        task["steers"].as_array_mut().expect("应有续聊队列").push(json!({
            "message_seq": sequence, "op_id": op_id, "prompt": "补充", "fallback_attachments": []
        }));
        let revision = task["revision"].as_u64().expect("应有修订序号");
        task["revision"] = json!(revision + 1);
        tx.save_task(&task)
    })
}

fn started(app: &App) -> Result<(Credentials, u64, Value)> {
    let primary = app.write(|tx| {
        spawn_task(tx, FIRST, START)?;
        pair(tx, "primary_fixture", "training")
    })?;
    let session = register(app, &primary, "training", "boot_first", START)?;
    beat(app, &primary, session, 1, START + 1, 0, json!([]))?;
    let assignment = pull(app, &primary, session, "pull_first", START + 2)?;
    assert_eq!(assignment["task_id"], FIRST);
    assert_eq!(assignment["message_seq"], 0);
    Ok((primary, session, assignment))
}

#[test]
fn crash_before_permit_requeues_but_lost_permit_never_replays() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (primary, old_session, first) = started(&app)?;
    assert!(pull(&app, &primary, old_session, "pull_first", START + 3)? == first);
    let session = register(&app, &primary, "training", "boot_second", START + 4)?;
    assert_eq!(phase(&task(&app)?), "queued");
    assert_eq!(
        begin(
            &app,
            &primary,
            old_session,
            &first,
            0,
            "op_first",
            START + 5
        )?["reason"],
        "session_superseded"
    );
    beat(&app, &primary, session, 1, START + 6, 0, json!([]))?;
    let second = pull(&app, &primary, session, "pull_second", START + 7)?;
    assert_eq!(
        second["lease_generation"],
        first["lease_generation"].as_u64().unwrap() + 1
    );
    assert_eq!(
        begin(&app, &primary, session, &second, 0, "op_first", START + 8)?["permit_granted"],
        true
    );
    assert_eq!(
        begin(&app, &primary, session, &second, 0, "op_first", START + 9)?["permit_granted"],
        false
    );
    let newest = register(&app, &primary, "training", "boot_third", START + 10)?;
    assert_eq!(phase(&task(&app)?), "send_permitted_unclaimed");
    assert_eq!(
        reconcile(
            &app,
            &primary,
            newest,
            ledger_entry(&second, false, false),
            START + 11
        )?["actions"][0]["action"],
        "wait_or_hold_page"
    );
    beat(&app, &primary, newest, 1, START + 12, 0, json!([]))?;
    assert!(pull(&app, &primary, newest, "pull_not_replayed", START + 13)?.is_null());
    app.write(|tx| lease::tick(tx, &policy(), START + 20_008))?;
    assert_eq!(phase(&task(&app)?), "unknown_needs_reconcile");
    assert_eq!(task(&app)?["lease_generation"], second["lease_generation"]);
    assert_eq!(app.read(|tx| Ok(tx.scan("runner_alert:")?.len()))?, 1);
    assert_eq!(
        reconcile(
            &app,
            &primary,
            newest,
            ledger_entry(&second, false, false),
            START + 20_009
        )?["actions"][0]["action"],
        "mark_unknown_needs_reconcile"
    );
    Ok(())
}

#[test]
fn expired_unsent_lease_is_fenced_and_deduped_pull_cannot_reassign() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (primary, generation, first) = started(&app)?;
    app.write(|tx| lease::tick(tx, &policy(), START + 10_002))?;
    beat(&app, &primary, generation, 2, START + 10_003, 0, json!([]))?;
    assert_eq!(phase(&task(&app)?), "queued");
    assert!(pull(&app, &primary, generation, "pull_first", START + 10_004)?.is_null());
    let second = pull(&app, &primary, generation, "pull_fresh", START + 10_005)?;
    assert_ne!(first["lease_generation"], second["lease_generation"]);
    assert_eq!(
        begin(
            &app,
            &primary,
            generation,
            &first,
            0,
            "op_first",
            START + 10_006
        )?["reason"],
        "stale_generation"
    );
    let reply = beat(
        &app,
        &primary,
        generation,
        3,
        START + 10_007,
        1,
        json!([ledger_entry(&first, true, false)]),
    )?;
    assert_eq!(
        reply["release_pages"][0]["lease_generation"],
        first["lease_generation"]
    );
    assert_eq!(task(&app)?["lease_generation"], second["lease_generation"]);
    Ok(())
}

#[test]
fn claimed_task_survives_runner_restart_and_completion_is_never_overwritten() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (primary, session, assignment) = started(&app)?;
    assert_eq!(
        begin(
            &app,
            &primary,
            session,
            &assignment,
            0,
            "op_first",
            START + 3
        )?["permit_granted"],
        true
    );
    authoritative_phase(&app, "claimed_by_model")?;
    let replacement = register(&app, &primary, "training", "boot_replacement", START + 5)?;
    let response = reconcile(
        &app,
        &primary,
        replacement,
        ledger_entry(&assignment, false, true),
        START + 6,
    )?;
    assert_eq!(response["actions"][0]["action"], "wait_or_hold_page");
    beat(&app, &primary, replacement, 1, START + 7, 0, json!([]))?;
    assert!(pull(&app, &primary, replacement, "pull_after_claim", START + 8)?.is_null());
    assert_eq!(phase(&task(&app)?), "claimed_by_model");
    authoritative_phase(&app, "completed")?;
    let committed = task(&app)?;
    for at in [START + 9, START + 10] {
        let response = reconcile(
            &app,
            &primary,
            replacement,
            ledger_entry(&assignment, false, true),
            at,
        )?;
        assert_eq!(response["actions"][0]["action"], "release_page");
        report(
            &app,
            &primary,
            replacement,
            &assignment,
            0,
            "op_first",
            "reconcile_confirmed_failed",
            at,
        )?;
        assert_eq!(task(&app)?, committed);
    }
    Ok(())
}

#[test]
fn only_one_follow_up_route_and_permit_per_message() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (primary, session, assignment) = started(&app)?;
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
    assert_eq!(
        app.read(|tx| lease::check_follow_up(
            tx,
            &tx.require(&format!("task:{FIRST}"))?,
            START + 4
        ))
        .unwrap_err()
        .to_string(),
        "CHAT_URL_MISSING"
    );
    let live = ledger_entry(&assignment, true, true);
    beat(&app, &primary, session, 2, START + 5, 1, json!([live]))?;
    steer(&app, 1, "op_second", START + 6)?;
    assert_eq!(
        begin(
            &app,
            &primary,
            session,
            &assignment,
            1,
            "op_second",
            START + 7
        )?["permit_granted"],
        false
    );
    let response = beat(&app, &primary, session, 3, START + 8, 1, json!([live]))?;
    assert_eq!(response["steer_dispatches"][0]["message_seq"], 1);
    assert!(pull(&app, &primary, session, "pull_while_open", START + 9)?.is_null());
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
        true
    );
    assert_eq!(
        begin(
            &app,
            &primary,
            session,
            &assignment,
            1,
            "op_second",
            START + 11
        )?["permit_granted"],
        false
    );
    report(
        &app,
        &primary,
        session,
        &assignment,
        1,
        "op_second",
        "prompt_sent_unconfirmed",
        START + 12,
    )?;
    let closed = ledger_entry(&assignment, false, true);
    beat(&app, &primary, session, 4, START + 13, 0, json!([closed]))?;
    steer(&app, 2, "op_third", START + 14)?;
    let reopened = pull(&app, &primary, session, "pull_reopen", START + 15)?;
    assert_eq!(reopened["action_kind"], "follow_up");
    assert_eq!(reopened["lease_generation"], assignment["lease_generation"]);
    assert_eq!(reopened["message_seq"], 2);
    assert_eq!(reopened["op_id"], "op_third");
    let response = beat(&app, &primary, session, 5, START + 16, 1, json!([live]))?;
    assert_eq!(response["steer_dispatches"], json!([]));
    assert!(
        app.read(|tx| lease::check_follow_up(
            tx,
            &tx.require(&format!("task:{FIRST}"))?,
            START + 11_000
        ))
        .is_err()
    );
    Ok(())
}

#[test]
fn fallback_excludes_primary_until_released_and_drained() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (primary, fallback) = app.write(|tx| {
        spawn_task(tx, FIRST, START)?;
        Ok((
            pair(tx, "primary_fixture", "training")?,
            pair(tx, "fallback_fixture", "dev_fallback")?,
        ))
    })?;
    let backup_session = register(&app, &fallback, "dev_fallback", "boot_backup", START)?;
    beat(&app, &fallback, backup_session, 1, START + 1, 0, json!([]))?;
    let assignment = pull(&app, &fallback, backup_session, "pull_backup", START + 2)?;
    assert_eq!(
        begin(
            &app,
            &fallback,
            backup_session,
            &assignment,
            0,
            "op_first",
            START + 3
        )?["permit_granted"],
        true
    );
    authoritative_phase(&app, "claimed_by_model")?;
    let primary_session = register(&app, &primary, "training", "boot_primary", START + 4)?;
    beat(&app, &primary, primary_session, 1, START + 5, 0, json!([]))?;
    app.write(|tx| spawn_task(tx, "task_next", START + 6))?;
    let active = ledger_entry(&assignment, true, true);
    assert_eq!(
        beat(
            &app,
            &fallback,
            backup_session,
            2,
            START + 7,
            1,
            json!([active])
        )?["drain"],
        true
    );
    assert!(
        pull(
            &app,
            &primary,
            primary_session,
            "pull_before_release",
            START + 8
        )?
        .is_null()
    );
    authoritative_phase(&app, "completed")?;
    let response = beat(
        &app,
        &fallback,
        backup_session,
        3,
        START + 9,
        1,
        json!([active]),
    )?;
    assert_eq!(response["release_pages"][0]["task_id"], FIRST);
    assert!(
        pull(
            &app,
            &primary,
            primary_session,
            "pull_before_drain",
            START + 10
        )?
        .is_null()
    );
    assert!(
        pull(
            &app,
            &fallback,
            backup_session,
            "pull_while_draining",
            START + 11
        )?
        .is_null()
    );
    beat(&app, &fallback, backup_session, 4, START + 12, 0, json!([]))?;
    let returned = pull(
        &app,
        &primary,
        primary_session,
        "pull_after_drain",
        START + 13,
    )?;
    assert_eq!(returned["task_id"], "task_next");
    assert!(
        returned["slot_fence_gen"].as_u64().unwrap()
            > assignment["slot_fence_gen"].as_u64().unwrap()
    );
    assert_eq!(
        begin(
            &app,
            &fallback,
            backup_session,
            &returned,
            0,
            "op_other",
            START + 14
        )?["reason"],
        "runner_mismatch"
    );
    Ok(())
}

#[test]
fn closed_before_first_page_heartbeat_can_reopen_without_changing_runner() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let (primary, session, assignment) = started(&app)?;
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
    let closed = ledger_entry(&assignment, false, true);
    beat(&app, &primary, session, 2, START + 5, 0, json!([closed]))?;
    steer(&app, 1, "op_reopen", START + 6)?;
    let reopened = pull(&app, &primary, session, "pull_closed", START + 7)?;
    assert_eq!(reopened["action_kind"], "follow_up");
    let live = ledger_entry(&assignment, true, true);
    beat(&app, &primary, session, 3, START + 8, 1, json!([live]))?;
    let delayed = reconcile(&app, &primary, session, closed, START + 9)?;
    assert_eq!(delayed["actions"][0]["action"], "wait_or_hold_page");
    let hold = app
        .read(|tx| Ok(presence::Slot::load(tx, SLOT)?.holds.pop()))?
        .expect("应仍持有同一页面");
    assert!(hold.page_open);
    assert_eq!(
        hold.lease.lease_generation,
        assignment["lease_generation"].as_u64().unwrap()
    );
    Ok(())
}

#[test]
fn wrong_token_or_role_and_stale_heartbeat_do_not_reauthorize() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let primary = app.write(|tx| pair(tx, "primary_fixture", "training"))?;
    let wrong = Credentials {
        runner_id: primary.runner_id.clone(),
        digest: sha(token()),
    };
    assert_eq!(
        register(&app, &wrong, "training", "boot_wrong", START)
            .unwrap_err()
            .to_string(),
        "RUNNER_UNAUTHORIZED"
    );
    assert_eq!(
        register(&app, &primary, "dev_fallback", "boot_wrong", START)
            .unwrap_err()
            .to_string(),
        "RUNNER_FORBIDDEN"
    );
    let generation = register(&app, &primary, "training", "boot_first", START)?;
    beat(&app, &primary, generation, 3, START + 1, 0, json!([]))?;
    beat(&app, &primary, generation, 2, START + 10_002, 0, json!([]))?;
    let snapshot = app.read(|tx| tx.require("runner:primary_fixture"))?;
    assert_eq!(snapshot["heartbeat_seq"], 3);
    assert_eq!(snapshot["last_seen_at"], START + 1);
    Ok(())
}

#[test]
fn runner_policy_defaults_and_config_override_protect_tunnel_jitter() -> Result<()> {
    let (_directory, mut app) = crate::test_app()?;
    let default_policy = Policy::from_app(&app);
    assert_eq!(default_policy.heartbeat_sec, 5);
    assert_eq!(default_policy.offline_sec, 60);
    assert_eq!(default_policy.lease_sec, 180);

    std::sync::Arc::make_mut(&mut app.config)["runner"] = json!({
        "offline_threshold_sec": 90,
        "lease_ttl_sec": 240
    });
    let custom = Policy::from_app(&app);
    assert_eq!(custom.offline_sec, 90);
    assert_eq!(custom.lease_sec, 240);
    Ok(())
}
