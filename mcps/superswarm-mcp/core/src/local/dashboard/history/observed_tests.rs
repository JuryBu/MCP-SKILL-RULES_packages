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
    assert_eq!(history["gemini_models"][1]["model"], "4_neon");
    assert_eq!(history["gemini_models"][1]["total"], 1);
    let observed_row = &history["rows"][1];
    assert_eq!(observed_row["requested_model"], "4_carbon");
    assert_eq!(observed_row["model"], "4_neon");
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
