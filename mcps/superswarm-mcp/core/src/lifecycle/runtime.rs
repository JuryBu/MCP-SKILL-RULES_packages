use super::compare_runtime;
use serde_json::{Map, Value, json};

const DOM_SOURCE: &str = "runner_dom_verified";
const WORKER_SOURCE: &str = "worker_report";
const FIELDS: [(&str, &str); 4] = [
    ("model", "verified_model"),
    ("mode", "verified_mode"),
    ("effort", "verified_effort"),
    ("subagent_count", "verified_subagent_count"),
];

fn dom_value(field: &str, value: &Value) -> bool {
    matches!(
        (field, value.as_str()),
        ("model", Some("4_hydrogen" | "4_neon" | "4_carbon")) | ("mode", Some("chat" | "task"))
    )
}

fn known(field: &str, value: &Value) -> bool {
    if field == "subagent_count" {
        value.is_u64()
    } else {
        value.as_str().is_some_and(|label| {
            !label.trim().is_empty() && !label.trim().eq_ignore_ascii_case("unknown")
        })
    }
}

fn actual<'runtime>(runtime: &'runtime Value, field: &str, alias: &str) -> Option<&'runtime Value> {
    runtime
        .get(field)
        .filter(|value| known(field, value))
        .or_else(|| runtime.get(alias).filter(|value| known(field, value)))
}

fn field_source<'record>(record: &'record Value, field: &str) -> Option<&'record str> {
    if let Some(sources) = record["verification_field_sources"].as_object() {
        sources.get(field).and_then(Value::as_str)
    } else {
        record["verification_source"].as_str()
    }
}

pub(crate) fn verified_value<'record>(record: &'record Value, field: &str) -> &'record Value {
    let Some(&(_, alias)) = FIELDS.iter().find(|(name, _)| *name == field) else {
        return &Value::Null;
    };
    let Some(value) = actual(&record["verified_runtime"], field, alias) else {
        return &Value::Null;
    };
    if record["provider"] == "gemini_web"
        && matches!(field, "model" | "mode")
        && !dom_value(field, value)
    {
        return &Value::Null;
    }
    if (record["verification_source"] == DOM_SOURCE
        || field_source(record, field) == Some(DOM_SOURCE))
        && (record["provider"] != "gemini_web" || !dom_value(field, value))
    {
        return &Value::Null;
    }
    value
}

fn sources(record: &Value, include: impl Fn(&str) -> bool) -> Map<String, Value> {
    FIELDS
        .into_iter()
        .filter(|(field, _)| include(field) && !verified_value(record, field).is_null())
        .filter_map(|(field, _)| match field_source(record, field) {
            Some(source @ (DOM_SOURCE | WORKER_SOURCE)) => Some((field.to_owned(), json!(source))),
            _ => None,
        })
        .collect()
}

fn metadata(fields: &[&str], sources: Map<String, Value>) -> Map<String, Value> {
    let source = match (fields.len(), sources.len()) {
        (0, _) => "unverified",
        (_, 0) => "unknown",
        (field_count, source_count) if field_count == source_count => {
            if sources.values().all(|value| value == DOM_SOURCE) {
                DOM_SOURCE
            } else if sources.values().all(|value| value == WORKER_SOURCE) {
                WORKER_SOURCE
            } else {
                "mixed"
            }
        }
        _ => "mixed",
    };
    Map::from_iter([
        ("verification_source".into(), json!(source)),
        ("verified_fields".into(), json!(fields)),
        ("verification_field_sources".into(), Value::Object(sources)),
    ])
}

pub(crate) fn visible_verification(record: &Value, visible: &Value) -> Map<String, Value> {
    let sources = sources(record, |field| known(field, &visible[field]));
    if sources.is_empty() {
        return Map::new();
    }
    let fields: Vec<_> = FIELDS
        .into_iter()
        .map(|(field, _)| field)
        .filter(|field| known(field, &visible[*field]))
        .collect();
    metadata(&fields, sources)
}

fn update_comparison(task: &mut Value, sources: Map<String, Value>) {
    let (mismatch, fields) = compare_runtime(task);
    task["runtime_mismatch"] = json!(mismatch);
    if let Some(object) = task.as_object_mut() {
        object.extend(metadata(&fields, sources));
    }
}

pub(crate) fn record_observed(task: &mut Value, observed: &Value) -> bool {
    if task["provider"] != "gemini_web" || !observed.is_object() {
        return false;
    }
    let mut merged = task["verified_runtime"]
        .as_object()
        .cloned()
        .unwrap_or_default();
    let mut sources = sources(task, |_| true);
    let mut changed = false;
    for (field, alias) in [("model", "verified_model"), ("mode", "verified_mode")] {
        let value = &observed[field];
        if dom_value(field, value) && verified_value(task, field).is_null() {
            merged.remove(alias);
            merged.insert(field.to_owned(), value.clone());
            sources.insert(field.to_owned(), json!(DOM_SOURCE));
            changed = true;
        }
    }
    if changed {
        task["verified_runtime"] = Value::Object(merged);
        update_comparison(task, sources);
    }
    changed
}

pub(super) fn record_runtime(task: &mut Value, args: &Value) {
    let mut merged = args["verified_runtime"].clone();
    let Some(fields) = merged.as_object_mut() else {
        return;
    };
    if task["provider"] == "gemini_web" {
        for key in ["model", "mode", "verified_model", "verified_mode"] {
            let field = key.strip_prefix("verified_").unwrap_or(key);
            if fields
                .get(key)
                .is_some_and(|value| !dom_value(field, value))
            {
                fields.remove(key);
            }
        }
    }
    let previous = &task["verified_runtime"];
    let mut sources = sources(task, |_| true);
    for (field, alias) in FIELDS
        .into_iter()
        .chain([("provider", "verified_provider")])
    {
        if let Some(value) = actual(&merged, field, alias) {
            merged[field] = value.clone();
            if field != "provider" {
                sources.insert(field.to_owned(), json!(WORKER_SOURCE));
            }
        } else if let Some(value) = actual(previous, field, alias)
            .or_else(|| merged.get(field))
            .or_else(|| merged.get(alias))
            .or_else(|| previous.get(field))
            .or_else(|| previous.get(alias))
        {
            merged[field] = value.clone();
        }
    }
    task["verified_runtime"] = merged;
    update_comparison(task, sources);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task() -> Value {
        json!({
            "provider": "gemini_web",
            "requested_runtime": {"model": "4_carbon", "mode": "task", "subagent_count": 1},
            "verified_runtime": null
        })
    }

    #[test]
    fn only_exact_dom_fields_are_admitted_idempotently() {
        let mut task = task();
        let invalid = json!({"model": "4_CARBON", "mode": " task ", "verified_model": "4_neon"});
        assert!(!record_observed(&mut task, &invalid));
        assert_eq!(task, self::task());
        let observation = json!({
            "model": "4_carbon", "mode": "task", "effort": "max", "subagent_count": 5,
            "provider": "dot", "verification_source": "worker_report", "private": "ignored"
        });
        assert!(record_observed(&mut task, &observation));
        assert_eq!(
            task["verified_runtime"],
            json!({"model": "4_carbon", "mode": "task"})
        );
        assert_eq!(task["verified_fields"], json!(["model", "mode"]));
        assert_eq!(task["verification_source"], DOM_SOURCE);
        assert_eq!(task["runtime_mismatch"], false);
        let snapshot = task.clone();
        assert!(!record_observed(&mut task, &observation));
        assert!(!record_observed(
            &mut task,
            &json!({"model": "4_neon", "mode": "chat"})
        ));
        assert_eq!(task, snapshot);
        let mut dot = json!({"provider": "dot", "verified_runtime": null});
        assert!(!record_observed(&mut dot, &observation));
        assert!(dot["verified_runtime"].is_null());
    }

    #[test]
    fn non_catalog_worker_reports_cannot_overwrite_a_valid_web_observation() {
        let mut task = task();
        let invalid = json!({"verified_runtime":{"model":"unlisted","verified_mode":"unexpected"}});
        record_runtime(&mut task, &invalid);
        assert!(record_observed(
            &mut task,
            &json!({"model":"4_carbon","mode":"task"})
        ));
        record_runtime(&mut task, &invalid);
        assert_eq!(
            task["verified_runtime"],
            json!({"model":"4_carbon","mode":"task"})
        );
        assert_eq!(task["verification_source"], DOM_SOURCE);
    }

    #[test]
    fn worker_first_keeps_known_aliases_and_dom_only_fills_missing_fields() {
        let mut task = task();
        record_runtime(
            &mut task,
            &json!({"verified_runtime": {"model": "unknown", "verified_model": "4_neon", "mode": null}}),
        );
        assert!(record_observed(
            &mut task,
            &json!({"model": "4_carbon", "mode": "task"})
        ));
        assert_eq!(task["verified_runtime"]["model"], "4_neon");
        assert_eq!(task["verified_runtime"]["mode"], "task");
        assert_eq!(task["runtime_mismatch"], true);
        assert_eq!(task["verification_source"], "mixed");
        assert_eq!(
            task["verification_field_sources"],
            json!({"model": "worker_report", "mode": "runner_dom_verified"})
        );
    }

    #[test]
    fn dom_first_is_replaced_only_by_known_worker_fields() {
        let mut task = task();
        assert!(record_observed(
            &mut task,
            &json!({"model": "4_neon", "mode": false})
        ));
        assert_eq!(task["verified_fields"], json!(["model"]));
        assert!(record_observed(&mut task, &json!({"mode": "task"})));
        record_runtime(
            &mut task,
            &json!({"verified_runtime": {"model": null, "mode": " UNKNOWN ", "effort": false}}),
        );
        assert_eq!(task["verification_source"], DOM_SOURCE);
        record_runtime(&mut task, &json!({"verified_runtime": {"model": "4_neon"}}));
        assert_eq!(task["verification_source"], "mixed");
        assert_eq!(
            task["verification_field_sources"],
            json!({"model": "worker_report", "mode": "runner_dom_verified"})
        );
        record_runtime(
            &mut task,
            &json!({"verified_runtime": {"model": "4_carbon", "mode": "task", "subagent_count": 0}}),
        );
        assert_eq!(task["verification_source"], WORKER_SOURCE);
        assert_eq!(task["verified_runtime"]["model"], "4_carbon");
        assert_eq!(task["verified_runtime"]["subagent_count"], 0);
        assert_eq!(task["runtime_mismatch"], true);
    }
}
