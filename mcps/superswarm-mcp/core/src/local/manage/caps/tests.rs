use super::set_slot_caps;
use crate::{
    App,
    local::manage::{add_account, caps_error},
    test_app,
};
use anyhow::Result;
use serde_json::{Value, json};
use std::sync::Arc;

const DOT_FIRST: &str = "fixture-dot-z";
const DOT_LAST: &str = "fixture-dot-a";
const GEMINI: &str = "fixture-gemini";
const MARKER: &str = "PRIVATE_CAPS_INPUT_MARKER";

fn fixtures() -> Result<(tempfile::TempDir, App)> {
    let (directory, app) = test_app()?;
    for (provider, target) in [
        ("dot", DOT_FIRST),
        ("gemini_web", GEMINI),
        ("dot", DOT_LAST),
    ] {
        add_account(
            &app,
            &json!({"provider": provider, "principal_id": target, "queue": "caps-fixture", "scopes": ["work"]}),
        )?;
    }
    Ok((directory, app))
}

fn accounts(app: &App) -> Result<[Value; 3]> {
    app.read(|tx| {
        Ok([
            tx.require(&format!("acct:{DOT_FIRST}"))?,
            tx.require(&format!("acct:{GEMINI}"))?,
            tx.require(&format!("acct:{DOT_LAST}"))?,
        ])
    })
}

fn assert_cap_error(
    app: &App,
    args: &Value,
    code: &str,
    field: &str,
    index: Option<usize>,
    bounds: Option<(u64, u64)>,
) {
    let error = set_slot_caps(app, args).unwrap_err();
    assert!(error.to_string().starts_with(code));
    let payload = caps_error(&error).expect("expected a typed capacity error");
    assert_eq!(payload["code"], code);
    assert_eq!(payload["field"], field);
    assert_eq!(payload["retryable"], false);
    assert_eq!(
        payload.get("index"),
        index.map(|index| json!(index)).as_ref()
    );
    match bounds {
        Some((min, max)) => {
            assert_eq!(payload["min"], min);
            assert_eq!(payload["max"], max);
        }
        None => {
            assert!(payload.get("min").is_none());
            assert!(payload.get("max").is_none());
        }
    }
    assert!(payload["message"].as_str().unwrap().contains(field));
    assert!(!payload["suggested_action"].as_str().unwrap().is_empty());
    assert!(!payload.to_string().contains(MARKER));
    assert!(!error.to_string().contains(MARKER));
}

#[test]
fn batch_preserves_order_and_old_single_reply() -> Result<()> {
    let (_directory, app) = fixtures()?;
    let batch = set_slot_caps(
        &app,
        &json!({"action": "set_slot_caps", "principal_ids": [DOT_FIRST, DOT_LAST], "soft_cap": 2, "hard_cap": 4}),
    )?;
    assert_eq!(
        batch,
        json!({"ok": true, "updated": [
            {"principal_id": DOT_FIRST, "soft_cap": 2, "hard_cap": 4},
            {"principal_id": DOT_LAST, "soft_cap": 2, "hard_cap": 4}
        ]})
    );
    let slots = set_slot_caps(
        &app,
        &json!({"action": "set_slot_caps", "slots": [DOT_LAST, DOT_FIRST], "hard_cap": 0, "soft_cap": null}),
    )?;
    assert_eq!(
        slots,
        json!({"ok": true, "updated": [
            {"principal_id": DOT_LAST, "soft_cap": 0, "hard_cap": 0},
            {"principal_id": DOT_FIRST, "soft_cap": 0, "hard_cap": 0}
        ]})
    );
    for selector in [
        json!({"principal_id": DOT_FIRST, "slot_id": null}),
        json!({"slot_id": DOT_FIRST}),
        json!({"principal_id": DOT_FIRST, "slot_id": DOT_FIRST}),
    ] {
        let mut args = selector;
        args["action"] = json!("set_slot_caps");
        args["soft_cap"] = json!(1);
        args["hard_cap"] = json!(3);
        assert_eq!(
            set_slot_caps(&app, &args)?,
            json!({"ok": true, "principal_id": DOT_FIRST, "soft_cap": 1, "hard_cap": 3})
        );
    }
    Ok(())
}

#[test]
fn bad_second_target_does_not_apply_any_change() -> Result<()> {
    let (_directory, app) = fixtures()?;
    let before = accounts(&app)?;
    for (args, code, field, bounds) in [
        (
            json!({"principal_ids": [DOT_FIRST, GEMINI, DOT_LAST], "hard_cap": 4}),
            "INVALID_ARGUMENT",
            "hard_cap",
            Some((0, 1)),
        ),
        (
            json!({"slots": [DOT_FIRST, GEMINI, DOT_LAST], "soft_cap": 2}),
            "INVALID_ARGUMENT",
            "soft_cap",
            Some((0, 1)),
        ),
        (
            json!({"principal_ids": [DOT_FIRST, MARKER, DOT_LAST], "hard_cap": 0}),
            "ACCOUNT_NOT_FOUND",
            "principal_ids",
            None,
        ),
        (
            json!({"slots": [DOT_FIRST, DOT_FIRST, DOT_LAST], "hard_cap": 0}),
            "INVALID_ARGUMENT",
            "slots",
            None,
        ),
        (
            json!({"slots": [DOT_FIRST, format!("{MARKER}/invalid"), DOT_LAST], "hard_cap": 0}),
            "INVALID_ARGUMENT",
            "slots",
            None,
        ),
    ] {
        assert_cap_error(&app, &args, code, field, Some(1), bounds);
        assert_eq!(accounts(&app)?, before);
    }
    Ok(())
}

#[test]
fn rejects_bad_shapes_and_never_echoes_unknown_fields() -> Result<()> {
    let (_directory, app) = fixtures()?;
    let before = accounts(&app)?;
    let mut unknown_field = json!({"principal_id": DOT_FIRST, "soft_cap": 0});
    unknown_field[MARKER] = json!(MARKER);
    for (args, field, bounds) in [
        (unknown_field, "arguments", None),
        (json!({"hard_cap": 1}), "principal_id", None),
        (
            json!({"principal_id": DOT_FIRST, "soft_cap": null, "hard_cap": null}),
            "soft_cap",
            None,
        ),
        (
            json!({"principal_id": DOT_FIRST, "slot_id": DOT_LAST, "hard_cap": 1}),
            "slot_id",
            None,
        ),
        (
            json!({"principal_id": DOT_FIRST, "principal_ids": [DOT_FIRST], "hard_cap": 1}),
            "principal_ids",
            None,
        ),
        (
            json!({"principal_ids": [DOT_FIRST], "slots": [DOT_FIRST], "hard_cap": 1}),
            "slots",
            None,
        ),
        (json!({"slots": [], "hard_cap": 1}), "slots", Some((1, 20))),
        (
            json!({"slots": vec![DOT_FIRST; 21], "hard_cap": 1}),
            "slots",
            Some((1, 20)),
        ),
        (json!({"slots": null, "hard_cap": 1}), "slots", None),
        (
            json!({"slot_id": DOT_FIRST, "hard_cap": -1}),
            "hard_cap",
            None,
        ),
        (
            json!({"slot_id": DOT_FIRST, "hard_cap": 2.5}),
            "hard_cap",
            None,
        ),
        (
            json!({"slot_id": DOT_FIRST, "hard_cap": MARKER}),
            "hard_cap",
            None,
        ),
    ] {
        assert_cap_error(&app, &args, "INVALID_ARGUMENT", field, None, bounds);
        assert_eq!(accounts(&app)?, before);
    }
    assert!(caps_error(&anyhow::anyhow!("INVALID_ARGUMENT soft_cap {MARKER}")).is_none());
    Ok(())
}

#[test]
fn cap_limits_follow_provider_and_do_not_reset_omitted_hard_cap() -> Result<()> {
    let (_directory, mut app) = fixtures()?;
    Arc::make_mut(&mut app.config)["early_close_verified"] = json!(true);
    let batch = set_slot_caps(
        &app,
        &json!({"principal_ids": [DOT_FIRST, GEMINI], "hard_cap": 15, "soft_cap": 4}),
    )?;
    assert_eq!(batch["updated"][1]["hard_cap"], 15);
    assert_cap_error(
        &app,
        &json!({"principal_ids": [DOT_FIRST, GEMINI], "hard_cap": 16}),
        "INVALID_ARGUMENT",
        "hard_cap",
        Some(1),
        Some((0, 15)),
    );
    assert_eq!(
        set_slot_caps(&app, &json!({"principal_id": DOT_FIRST, "hard_cap": 64}))?["hard_cap"],
        64
    );
    assert_cap_error(
        &app,
        &json!({"principal_id": DOT_FIRST, "hard_cap": 65}),
        "INVALID_ARGUMENT",
        "hard_cap",
        None,
        Some((0, 64)),
    );

    Arc::make_mut(&mut app.config)["early_close_verified"] = json!(false);
    let reduced = set_slot_caps(&app, &json!({"slots": [GEMINI], "soft_cap": 1}))?;
    assert_eq!(reduced["updated"][0]["hard_cap"], 15);
    assert_eq!(reduced["updated"][0]["soft_cap"], 1);
    assert_cap_error(
        &app,
        &json!({"principal_id": GEMINI, "soft_cap": 2}),
        "INVALID_ARGUMENT",
        "soft_cap",
        None,
        Some((0, 1)),
    );
    Ok(())
}

#[test]
fn lowering_batch_to_zero_leaves_queued_and_claimed_records_untouched() -> Result<()> {
    let (_directory, app) = fixtures()?;
    app.write(|tx| {
        tx.save_task(&json!({
            "id": "caps-fixture-queued", "slot_id": DOT_FIRST, "provider": "dot",
            "internal_phase": "queued", "created_at": 1, "revision": 2,
        }))?;
        tx.save_task(&json!({
            "id": "caps-fixture-claimed", "slot_id": GEMINI, "provider": "gemini_web",
            "internal_phase": "claimed_by_model", "created_at": 2, "revision": 4,
            "claimed_at": 3, "lease_expires_at": 999999, "lease_generation": 1,
            "message_seq": 1,
        }))
    })?;
    let before = app.read(|tx| tx.active_tasks())?;
    assert_eq!(before.len(), 2);
    let lowered = set_slot_caps(
        &app,
        &json!({"principal_ids": [DOT_FIRST, GEMINI], "hard_cap": 0}),
    )?;
    for (index, target) in [DOT_FIRST, GEMINI].into_iter().enumerate() {
        assert_eq!(
            lowered["updated"][index],
            json!({"principal_id": target, "hard_cap": 0, "soft_cap": 0})
        );
    }
    assert_eq!(app.read(|tx| tx.active_tasks())?, before);
    Ok(())
}
