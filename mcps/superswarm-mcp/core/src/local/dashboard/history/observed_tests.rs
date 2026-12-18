use super::*;
use crate::lifecycle::record_observed;

fn terminal(task_id: &str, completed_at: u64) -> Value {
    json!({
        "id": task_id, "revision": 1, "provider": "gemini_web",
        "internal_phase": "completed", "completed_at": completed_at,
        "requested_runtime": {"model": "4_carbon", "mode": "task", "subagent_count": 1}
    })
}

#[test]
fn history_groups_dom_only_by_actual_model_and_keeps_unknown_fields_empty() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut observed = terminal("observed_model", 5000);
    let mut mode_only = terminal("observed_mode", 6000);
    assert!(record_observed(
        &mut observed,
        &json!({"model": "4_neon", "mode": "task"})
    ));
    assert!(record_observed(
        &mut mode_only,
        &json!({"mode": "task", "model": "4_NEON", "subagent_count": 5})
    ));
    app.write(|tx| {
        crate::notice::finish(tx, &observed)?;
        crate::notice::finish(tx, &mode_only)
    })?;
    let history = app.read(|tx| {
        report(
            tx,
            "all",
            0,
            "gemini_web",
            0,
            &Default::default(),
            &BTreeSet::new(),
        )
    })?;
    assert_eq!(history["total"], 2);
    assert!(history["gemini_models"][0]["model"].is_null());
    assert_eq!(history["gemini_models"][0]["total"], 1);
    assert_eq!(history["gemini_models"][1]["model"], "neon");
    assert_eq!(history["gemini_models"][1]["total"], 1);
    let observed_row = &history["rows"][1];
    assert_eq!(observed_row["requested_model"], "4_carbon");
    assert_eq!(observed_row["model"], "neon");
    assert_eq!(observed_row["mode"], "task");
    assert!(observed_row["effort"].is_null());
    assert!(observed_row["subagent_count"].is_null());
    assert_eq!(observed_row["verification_source"], "runner_dom_verified");
    assert_eq!(observed_row["verified_fields"], json!(["model", "mode"]));
    assert_eq!(
        observed_row["verification_field_sources"],
        json!({"model": "runner_dom_verified", "mode": "runner_dom_verified"})
    );
    assert!(history["rows"][0]["model"].is_null());
    assert_eq!(history["rows"][0]["verified_fields"], json!(["mode"]));
    Ok(())
}

#[test]
fn gemini_totals_merge_aliases_without_changing_old_ledger_rows() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let legacy = json!({
        "provider":"gemini_web","status":"completed","completed_at":1000,
        "requested_runtime":{"model":"4_carbon","mode":"task","effort":"high"},
        "verified_runtime":{"model":"4_carbon","mode":"task","effort":"high"},
        "verification_source":"runner_dom_verified",
    });
    let mut retired = legacy.clone();
    retired["completed_at"] = json!(2000);
    retired["requested_runtime"]["model"] = json!("4_hydrogen");
    retired["verified_runtime"]["model"] = json!("4_hydrogen");
    let mut current = terminal("current_chat", 3000);
    current["requested_runtime"] = json!({"model":"carbon","mode":"chat"});
    assert!(record_observed(
        &mut current,
        &json!({"model":"4_carbon","mode":"chat","effort":"high"})
    ));
    app.write(|tx| {
        tx.put("usage:legacy_task", &legacy)?;
        tx.put("usage:retired_task", &retired)?;
        crate::notice::finish(tx, &current)
    })?;
    app.read(|tx| {
        let history = report(
            tx,
            "all",
            0,
            "gemini_web",
            0,
            &Default::default(),
            &BTreeSet::new(),
        )?;
        assert_eq!(history["gemini_models"][0]["model"], "4_hydrogen");
        assert_eq!(history["gemini_models"][0]["total"], 1);
        assert_eq!(history["gemini_models"][1]["model"], "carbon");
        assert_eq!(history["gemini_models"][1]["total"], 2);
        assert_eq!(history["rows"][0]["model"], "carbon");
        assert_eq!(history["rows"][0]["effort"], "high");
        assert!(history["rows"][0]["requested_effort"].is_null());
        assert_eq!(
            history["rows"][0]["verification_field_sources"]["effort"],
            "runner_dom_verified"
        );
        assert_eq!(history["rows"][1]["model"], "4_hydrogen");
        assert_eq!(history["rows"][2]["model"], "4_carbon");
        assert!(history["rows"][2]["effort"].is_null());
        assert!(history["rows"][2]["requested_effort"].is_null());
        assert_eq!(tx.require("usage:legacy_task")?, legacy);
        assert_eq!(tx.require("usage:retired_task")?, retired);
        Ok(())
    })
}
