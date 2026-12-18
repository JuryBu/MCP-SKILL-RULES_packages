use crate::{phase, test_app};
use anyhow::Result;

use super::{
    App, Credentials, FIRST, SLOT, START, Value, beat, begin, json, lease, pair, pull, register,
    register_with_capabilities, spawn_task, task,
};

fn queued(app: &App, model: &str, mode: &str, effort: Option<&str>) -> Result<Credentials> {
    app.write(|tx| {
        spawn_task(tx, FIRST, START)?;
        let account_key = format!("acct:{SLOT}");
        let mut account = tx.require(&account_key)?;
        account["models"] = json!(["4_carbon", "4_neon", "helium"]);
        tx.put(&account_key, &account)?;
        let mut row = tx.require(&format!("task:{FIRST}"))?;
        row["model"] = json!(model);
        row["mode"] = json!(mode);
        row["effort"] = json!(effort);
        row["requested_runtime"] = json!({
            "provider": "gemini_web", "model": model, "mode": mode, "effort": effort,
        });
        tx.save_task(&row)?;
        pair(tx, "gemini_compat_runner", "training")
    })
}

#[test]
fn retired_queued_task_releases_only_before_any_send_evidence() -> Result<()> {
    for (marker, value) in [
        ("unused", Value::Null),
        ("send_permitted_at", json!(START)),
        ("runner_gates", json!({"0":{"send_permitted_at":START}})),
        ("runner_progress", json!({"stage":"reconcile_unknown"})),
    ] {
        let (_root, app) = test_app()?;
        queued(&app, "4_hydrogen", "task", None)?;
        app.write(|tx| {
            let mut row = tx.require(&format!("task:{FIRST}"))?;
            row[marker] = value.clone();
            tx.save_task(&row)?;
            lease::tick(tx, &super::policy(), START + 1)
        })?;
        let after = task(&app)?;
        if value.is_null() {
            assert_eq!(phase(&after), "failed");
            assert_eq!(after["error"]["code"], "MODEL_UNAVAILABLE");
            assert!(app.read(|tx| tx.active_tasks())?.is_empty());
        } else {
            assert_eq!(phase(&after), "queued");
            assert_eq!(after[marker], value);
        }
        assert_eq!(after["model"], "4_hydrogen");
    }
    Ok(())
}

#[test]
fn capable_runner_cannot_borrow_the_online_fallbacks_slot() -> Result<()> {
    let (_directory, app) = test_app()?;
    let active = queued(&app, "carbon", "chat", Some("high"))?;
    let old = app.write(|tx| pair(tx, "previous", "dev_fallback"))?;
    let old_gen = register(&app, &old, "dev_fallback", "pre", START)?;
    beat(&app, &old, old_gen, 1, START + 1, 0, json!([]))?;
    let current_gen = register_with_capabilities(
        &app,
        &active,
        "training",
        "new",
        START + 2,
        Some(json!({"gemini_chat_effort":true, "gemini_v2_models":true})),
    )?;
    beat(&app, &active, current_gen, 1, START + 3, 0, json!([]))?;
    app.write(|tx| {
        tx.put(
            &format!("runner_slot:{SLOT}"),
            &json!({
                "slot_fence_gen":1, "active_owner_runner_id":"previous", "holds":[]
            }),
        )
    })?;
    let can_queue = || {
        app.read(|tx| {
            Ok(crate::runner::can_queue(
                tx,
                SLOT,
                &active.runner_id,
                false,
                START + 4,
            ))
        })
    };
    assert!(!can_queue()?);
    assert!(pull(&app, &active, current_gen, "before", START + 4)?.is_null());
    app.write(|tx| {
        let mut runner = tx.require("runner:previous")?;
        runner["drained"] = json!(true);
        tx.put("runner:previous", &runner)
    })?;
    assert!(can_queue()?);
    assert_eq!(
        pull(&app, &active, current_gen, "after", START + 5)?["effort"],
        "high"
    );
    Ok(())
}

#[test]
fn gemini_rolls_back_to_old_wire_model_without_rewriting_the_task() -> Result<()> {
    let (_directory, app) = test_app()?;
    let runner = queued(&app, "neon", "task", None)?;
    let current = register_with_capabilities(
        &app,
        &runner,
        "training",
        "current_boot",
        START,
        Some(json!({"gemini_v2_models": true, "gemini_chat_effort": true})),
    )?;
    let runner_key = format!("runner:{}", runner.runner_id);
    let record = app.read(|tx| tx.require(&runner_key))?;
    assert_eq!(record["gemini_v2_models"], true);
    assert_eq!(record["gemini_chat_effort"], true);
    beat(&app, &runner, current, 1, START + 1, 0, json!([]))?;
    let new_lease = pull(&app, &runner, current, "current-pull", START + 2)?;
    assert_eq!(new_lease["task_id"], FIRST);
    assert_eq!(new_lease["model"], "neon");
    assert!(new_lease.get("effort").is_none());

    let legacy = register(&app, &runner, "training", "legacy_boot", START + 3)?;
    assert!(legacy > current);
    let record = app.read(|tx| tx.require(&runner_key))?;
    assert_eq!(record["gemini_v2_models"], false);
    assert_eq!(record["gemini_chat_effort"], false);
    assert_eq!(phase(&task(&app)?), "queued");
    assert!(
        pull(&app, &runner, current, "current-pull", START + 4).is_err(),
        "旧会话不能重放已回收的租约"
    );
    beat(&app, &runner, legacy, 1, START + 5, 0, json!([]))?;
    let before_late_heartbeat = app.read(|tx| tx.require(&runner_key))?;
    let error = beat(&app, &runner, current, 2, START + 6, 0, json!([]))
        .expect_err("旧代心跳不能恢复新能力");
    assert_eq!(error.to_string(), "SESSION_SUPERSEDED");
    assert_eq!(
        app.read(|tx| tx.require(&runner_key))?,
        before_late_heartbeat
    );
    let old_lease = pull(&app, &runner, legacy, "legacy-pull", START + 6)?;
    assert_eq!(old_lease["task_id"], FIRST);
    assert_eq!(old_lease["model"], "4_neon");
    assert!(old_lease.get("effort").is_none());
    assert!(
        old_lease["lease_generation"].as_u64().unwrap()
            > new_lease["lease_generation"].as_u64().unwrap()
    );
    assert_eq!(
        pull(&app, &runner, legacy, "legacy-pull", START + 7)?,
        old_lease
    );
    let record = task(&app)?;
    assert_eq!(record["model"], "neon");
    assert_eq!(record["requested_runtime"]["model"], "neon");
    Ok(())
}

#[test]
fn gemini_rollout_does_not_redispatch_permitted_legacy_carbon_or_neon() -> Result<()> {
    for (canonical, historical) in [("carbon", "4_carbon"), ("neon", "4_neon")] {
        let (_directory, app) = test_app()?;
        let runner = queued(&app, canonical, "task", None)?;
        app.write(|tx| {
            let mut row = tx.require(&format!("task:{FIRST}"))?;
            row["model"] = json!(historical);
            row["requested_runtime"]["model"] = json!(historical);
            tx.save_task(&row)
        })?;
        let old_session = register(&app, &runner, "training", "old_boot", START)?;
        beat(&app, &runner, old_session, 1, START + 1, 0, json!([]))?;
        let assignment = pull(&app, &runner, old_session, "old-pull", START + 2)?;
        assert_eq!(assignment["task_id"], FIRST);
        assert_eq!(assignment["model"], historical);
        assert_eq!(
            begin(
                &app,
                &runner,
                old_session,
                &assignment,
                0,
                "sent",
                START + 3
            )?["permit_granted"],
            true
        );
        let before = task(&app)?;
        assert!(before["send_permitted_at"].is_u64());

        let new_session = register_with_capabilities(
            &app,
            &runner,
            "training",
            "new_boot",
            START + 4,
            Some(json!({"gemini_v2_models": true, "gemini_chat_effort": true})),
        )?;
        beat(&app, &runner, new_session, 1, START + 5, 0, json!([]))?;
        assert!(pull(&app, &runner, new_session, "new-pull", START + 6)?.is_null());
        assert_eq!(
            begin(
                &app,
                &runner,
                new_session,
                &assignment,
                0,
                "sent",
                START + 7
            )?["permit_granted"],
            false
        );
        let after = task(&app)?;
        assert_ne!(phase(&after), "queued");
        for key in [
            "model",
            "requested_runtime",
            "lease_generation",
            "send_permitted_at",
        ] {
            assert_eq!(after[key], before[key], "{historical}: {key}");
        }
    }
    Ok(())
}

#[test]
fn gemini_lease_checks_model_and_effort_capabilities_independently() -> Result<()> {
    for (capabilities, model, mode, effort, wire_model) in [
        (json!({}), "helium", "task", None, None),
        (
            json!({"gemini_chat_effort": true}),
            "helium",
            "task",
            None,
            None,
        ),
        (
            json!({"gemini_v2_models": true}),
            "helium",
            "task",
            None,
            Some("helium"),
        ),
        (
            json!({"gemini_v2_models": true}),
            "carbon",
            "chat",
            Some("low"),
            None,
        ),
        (json!({}), "carbon", "chat", None, Some("4_carbon")),
        (
            json!({"gemini_chat_effort": true}),
            "carbon",
            "chat",
            Some("low"),
            Some("4_carbon"),
        ),
        (
            json!({"gemini_v2_models": true, "gemini_chat_effort": true}),
            "helium",
            "chat",
            Some("medium"),
            Some("helium"),
        ),
        (
            json!({"gemini_v2_models": true, "gemini_chat_effort": true}),
            "carbon",
            "chat",
            Some("high"),
            Some("carbon"),
        ),
        (
            json!({"gemini_v2_models": true, "gemini_chat_effort": true}),
            "carbon",
            "task",
            Some("high"),
            None,
        ),
    ] {
        let (_directory, app) = test_app()?;
        let runner = queued(&app, model, mode, effort)?;
        let session = register_with_capabilities(
            &app,
            &runner,
            "training",
            "compat_boot",
            START,
            Some(capabilities.clone()),
        )?;
        beat(&app, &runner, session, 1, START + 1, 0, json!([]))?;
        let before = task(&app)?;
        let assignment = pull(&app, &runner, session, "compat-pull", START + 2)?;
        if let Some(wire_model) = wire_model {
            assert_eq!(assignment["task_id"], FIRST);
            assert_eq!(assignment["model"], wire_model);
            assert_eq!(assignment["mode"], mode);
            assert_eq!(assignment.get("effort").cloned(), effort.map(Value::from));
            assert_eq!(task(&app)?["model"], model);
        } else {
            assert!(
                assignment.is_null(),
                "{capabilities} / {model} / {effort:?}"
            );
            assert_eq!(task(&app)?, before);
        }
    }
    Ok(())
}

#[test]
fn gemini_late_heartbeat_does_not_share_capabilities_with_a_separately_paired_runner() -> Result<()>
{
    let (_directory, app) = test_app()?;
    let current = queued(&app, "helium", "chat", Some("high"))?;
    let legacy = app.write(|tx| pair(tx, "separate_legacy_runner", "training"))?;
    let current_session = register_with_capabilities(
        &app,
        &current,
        "training",
        "current_boot",
        START,
        Some(json!({"gemini_v2_models": true, "gemini_chat_effort": true})),
    )?;
    let legacy_session = register(&app, &legacy, "training", "legacy_boot", START + 1)?;
    beat(&app, &legacy, legacy_session, 1, START + 2, 0, json!([]))?;
    let key = format!("runner:{}", legacy.runner_id);
    let before = app.read(|tx| tx.require(&key))?;
    beat(&app, &current, current_session, 1, START + 3, 0, json!([]))?;
    assert_eq!(app.read(|tx| tx.require(&key))?, before);
    assert!(pull(&app, &legacy, legacy_session, "legacy-pull", START + 4)?.is_null());
    assert_eq!(phase(&task(&app)?), "queued");
    Ok(())
}

#[test]
fn gemini_progress_keeps_only_observed_chat_effort_and_accepts_legacy_model_evidence() -> Result<()>
{
    for (mode, requested_effort, observed_effort, expected_effort, mismatch) in [
        ("task", None, Some("high"), None, false),
        (
            "chat",
            Some("medium"),
            Some("medium"),
            Some("medium"),
            false,
        ),
        ("chat", Some("high"), Some("low"), Some("low"), true),
        ("chat", Some("medium"), None, None, false),
        ("chat", None, Some("low"), Some("low"), false),
        ("chat", None, Some("free text"), None, false),
    ] {
        let (_directory, app) = test_app()?;
        let runner = queued(&app, "carbon", mode, requested_effort)?;
        let session = register_with_capabilities(
            &app,
            &runner,
            "training",
            "observed_boot",
            START,
            Some(json!({"gemini_v2_models": true, "gemini_chat_effort": true})),
        )?;
        beat(&app, &runner, session, 1, START + 1, 0, json!([]))?;
        let assignment = pull(&app, &runner, session, "observed-pull", START + 2)?;
        let mut observed = json!({"model": "4_carbon", "mode": mode});
        if let Some(observed_effort) = observed_effort {
            observed["effort"] = json!(observed_effort);
        }
        let permit = app.write(|tx| {
            lease::begin(
                tx,
                &runner,
                serde_json::from_value(json!({
                    "runner_id":runner.runner_id, "session_gen":session,
                    "slot_id":SLOT, "slot_fence_gen":assignment["slot_fence_gen"],
                    "task_id":FIRST, "lease_generation":assignment["lease_generation"],
                    "message_seq":0, "op_id":"observe",
                    "observed_runtime":if requested_effort.is_some() { observed.clone() } else { Value::Null }
                }))?,
                START + 3,
            )
        })?;
        if requested_effort.is_some() && requested_effort != observed_effort {
            assert_eq!(permit["permit_granted"], false);
            assert_eq!(permit["reason"], "DOM_VERIFICATION_FAILED");
            let failed = task(&app)?;
            assert_eq!(phase(&failed), "failed");
            assert!(failed["send_permitted_at"].is_null());
            assert!(failed["verified_runtime"].is_null());
            assert!(pull(&app, &runner, session, "after-denial", START + 6)?.is_null());
            continue;
        }
        assert_eq!(permit["permit_granted"], true);
        app.write(|tx| {
            lease::progress(
                tx,
                &runner,
                serde_json::from_value(json!({
                    "session_gen": session, "task_id": FIRST,
                    "lease_generation": assignment["lease_generation"], "message_seq": 0,
                    "op_id": "observe", "phase": "prompt_sent_unconfirmed",
                    "observed_runtime": observed,
                }))?,
                START + 4,
            )
        })?;
        let row = task(&app)?;
        assert_eq!(row["verified_runtime"]["model"], "carbon");
        assert_eq!(row["verified_runtime"]["mode"], mode);
        assert_eq!(row["runtime_mismatch"], mismatch);
        assert_eq!(row["verification_source"], "runner_dom_verified");
        assert_eq!(
            row["verified_runtime"].get("effort").cloned(),
            expected_effort.map(Value::from)
        );
        assert_eq!(
            row["verification_field_sources"].get("effort").cloned(),
            expected_effort.map(|_| json!("runner_dom_verified"))
        );
    }
    Ok(())
}
