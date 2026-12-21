use super::*;
use crate::lifecycle::record_observed;

#[test]
fn dot_usage_keeps_xhigh_but_not_unrecognized_effort() {
    let accepted = json!({"effort":"xhigh"});
    assert_eq!(runtime(|field| &accepted[field]), accepted);
    let unknown = json!({"effort":"arbitrary"});
    assert!(runtime(|field| &unknown[field]).is_null());
}

#[test]
fn dom_usage_keeps_observed_fields_separate_from_requested_fields() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let mut task = json!({
        "provider": "gemini_web", "internal_phase": "completed",
        "requested_runtime": {"model": "4_carbon", "mode": "task", "subagent_count": 1}
    });
    assert!(record_observed(
        &mut task,
        &json!({"model": "4_neon", "mode": "task", "subagent_count": 5, "effort": "high"})
    ));
    let usage = app.write(|tx| record(tx, &task, "dom_usage", 1, "dom_usage_event", 0, None))?;
    assert_eq!(
        usage["verified_runtime"],
        json!({"model": "neon", "mode": "task"})
    );
    assert_eq!(usage["requested_runtime"]["subagent_count"], 1);
    assert_eq!(usage["verification_source"], "runner_dom_verified");
    assert_eq!(usage["verified_fields"], json!(["model", "mode"]));
    assert_eq!(
        usage["verification_field_sources"],
        json!({"model": "runner_dom_verified", "mode": "runner_dom_verified"})
    );
    Ok(())
}

#[test]
fn usage_only_labels_fields_that_survive_sanitization() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    let task = json!({
        "provider": "gemini_web", "internal_phase": "completed",
        "verified_runtime": {"model": "sk-private-fixture", "mode": "task", "subagent_count": 3},
        "verification_source": "mixed",
        "verification_field_sources": {
            "model": "worker_report", "mode": "runner_dom_verified", "subagent_count": "runner_dom_verified"
        }
    });
    let usage = app.write(|tx| record(tx, &task, "dom_usage", 1, "dom_usage_event", 0, None))?;
    assert_eq!(usage["verified_runtime"], json!({"mode": "task"}));
    assert_eq!(usage["verification_source"], "runner_dom_verified");
    assert_eq!(usage["verified_fields"], json!(["mode"]));
    assert_eq!(
        usage["verification_field_sources"],
        json!({"mode": "runner_dom_verified"})
    );
    assert!(!usage.to_string().contains("sk-private-fixture"));
    Ok(())
}
