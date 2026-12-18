use super::compare_runtime;
use crate::gemini;
use serde_json::{Map, Value, json};

const DOM_SOURCE: &str = "runner_dom_verified";
const WORKER_SOURCE: &str = "worker_report";
const FIELDS: [(&str, &str); 4] = [
    ("model", "verified_model"),
    ("mode", "verified_mode"),
    ("effort", "verified_effort"),
    ("subagent_count", "verified_subagent_count"),
];

fn valid_mode(value: &Value) -> bool {
    matches!(value.as_str(), Some("chat" | "task"))
}

fn valid_effort(value: &Value) -> bool {
    value.as_str().is_some_and(gemini::effort)
}

fn task_requested(task: &Value) -> bool {
    task["mode"] == "task"
        || task["requested_runtime"]["mode"] == "task"
        || task["requested_runtime"]["requested_mode"] == "task"
}

fn reported_model(task: &Value, value: &Value) -> Option<&'static str> {
    let model = value.as_str()?;
    gemini::canonical(model).or_else(|| {
        (model == "4_hydrogen"
            && actual(&task["requested_runtime"], "model", "requested_model")
                .or_else(|| task.get("model"))
                .and_then(Value::as_str)
                .and_then(gemini::historical)
                == Some("4_hydrogen"))
        .then_some("4_hydrogen")
    })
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

fn gemini_chat_effort(record: &Value) -> Option<&Value> {
    if task_requested(record) || verified_value(record, "mode") != "chat" {
        return None;
    }
    let runtime = &record["verified_runtime"];
    runtime
        .get("effort")
        .filter(|value| valid_effort(value))
        .or_else(|| {
            runtime
                .get("verified_effort")
                .filter(|value| valid_effort(value))
        })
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
    let from_dom = field_source(record, field) == Some(DOM_SOURCE);
    let runtime = &record["verified_runtime"];
    if record["provider"] == "gemini_web" {
        if field == "effort" {
            return if from_dom {
                gemini_chat_effort(record).unwrap_or(&Value::Null)
            } else {
                &Value::Null
            };
        }
        let valid = |value: &&Value| match field {
            "model" => value.as_str().and_then(gemini::historical).is_some(),
            "mode" => valid_mode(value),
            "subagent_count" => !from_dom && value.is_u64(),
            _ => false,
        };
        return runtime
            .get(field)
            .filter(valid)
            .or_else(|| runtime.get(alias).filter(valid))
            .unwrap_or(&Value::Null);
    }
    if from_dom || record["verification_source"] == DOM_SOURCE {
        return &Value::Null;
    }
    actual(runtime, field, alias).unwrap_or(&Value::Null)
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
    task["verification_field_sources"] = Value::Object(sources.clone());
    let (mismatch, fields) = compare_runtime(task);
    task["runtime_mismatch"] = json!(mismatch);
    if let Some(object) = task.as_object_mut() {
        object.extend(metadata(&fields, sources));
    }
}

fn gemini_fields(task: &Value) -> Map<String, Value> {
    let mut fields: Map<_, _> = FIELDS
        .into_iter()
        .filter_map(|(field, _)| {
            let value = verified_value(task, field);
            (!value.is_null()).then(|| (field.to_owned(), value.clone()))
        })
        .collect();
    if actual(&task["verified_runtime"], "provider", "verified_provider")
        .is_some_and(|provider| provider == "gemini_web")
    {
        fields.insert("provider".into(), json!("gemini_web"));
    }
    fields
}

pub(crate) fn record_observed(task: &mut Value, observed: &Value) -> bool {
    if task["provider"] != "gemini_web" || !observed.is_object() {
        return false;
    }
    let mut merged = gemini_fields(task);
    let mut sources = sources(task, |_| true);
    let mut changed = false;
    let chat_model = reported_model(task, &observed["model"])
        .filter(|_| !task_requested(task) && observed["mode"] == "chat");
    for (field, observed) in [
        (
            "model",
            reported_model(task, &observed["model"]).map(|label| json!(label)),
        ),
        (
            "mode",
            observed
                .get("mode")
                .filter(|mode| valid_mode(mode))
                .cloned(),
        ),
    ] {
        if let Some(value) = observed
            && (!merged.contains_key(field)
                || (chat_model.is_some() && field_source(task, field) != Some(DOM_SOURCE)))
        {
            merged.insert(field.to_owned(), value);
            sources.insert(field.to_owned(), json!(DOM_SOURCE));
            changed = true;
        }
    }
    if chat_model.is_some()
        && merged
            .get("model")
            .and_then(Value::as_str)
            .and_then(gemini::historical)
            == chat_model
        && valid_effort(&observed["effort"])
        && !merged.contains_key("effort")
        && merged.get("mode").is_some_and(|mode| mode == "chat")
    {
        merged.insert("effort".into(), observed["effort"].clone());
        sources.insert("effort".into(), json!(DOM_SOURCE));
        changed = true;
    }
    if changed {
        task["verified_runtime"] = Value::Object(merged);
        update_comparison(task, sources);
    }
    changed
}

fn record_gemini_runtime(task: &mut Value, reported: &Map<String, Value>) {
    let mut merged = gemini_fields(task);
    let mut sources = sources(task, |_| true);
    for (field, alias) in FIELDS {
        if !task_requested(task)
            && matches!(field, "model" | "mode")
            && field_source(task, field) == Some(DOM_SOURCE)
        {
            continue;
        }
        let validated = |value: &Value| match field {
            "model" => reported_model(task, value).map(|model| {
                merged
                    .get(field)
                    .filter(|previous| {
                        previous.as_str().and_then(gemini::historical) == Some(model)
                    })
                    .cloned()
                    .unwrap_or_else(|| json!(model))
            }),
            "mode" if !merged.contains_key("effort") && valid_mode(value) => Some(value.clone()),
            "subagent_count" if value.is_u64() => Some(value.clone()),
            _ => None,
        };
        if let Some(value) = reported
            .get(field)
            .and_then(&validated)
            .or_else(|| reported.get(alias).and_then(&validated))
        {
            merged.insert(field.to_owned(), value);
            sources.insert(field.to_owned(), json!(WORKER_SOURCE));
        }
    }
    if ["provider", "verified_provider"].into_iter().any(|field| {
        reported
            .get(field)
            .is_some_and(|value| value == "gemini_web")
    }) {
        merged.insert("provider".into(), json!("gemini_web"));
    }
    if !merged.is_empty() || task["verified_runtime"].is_object() {
        task["verified_runtime"] = Value::Object(merged);
        update_comparison(task, sources);
    }
}

pub(super) fn record_runtime(task: &mut Value, args: &Value) {
    let reported = &args["verified_runtime"];
    let Some(fields) = reported.as_object() else {
        return;
    };
    if task["provider"] == "gemini_web" {
        record_gemini_runtime(task, fields);
        return;
    }
    let mut merged = reported.clone();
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
            json!({"model": "carbon", "mode": "task"})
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
            json!({"model":"carbon","mode":"task"})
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
        assert_eq!(task["verified_runtime"]["model"], "neon");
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
        assert_eq!(task["verified_runtime"]["model"], "carbon");
        assert_eq!(task["verified_runtime"]["subagent_count"], 0);
        assert_eq!(task["runtime_mismatch"], true);
    }

    #[test]
    fn chat_effort_is_read_from_the_dom_and_survives_worker_reports() {
        for effort in gemini::EFFORTS {
            let mut task = task();
            task["requested_runtime"] = json!({"model":"4_carbon","mode":"chat"});
            record_runtime(
                &mut task,
                &json!({"verified_runtime":{"mode":"task","effort":"low","private":"fixture"}}),
            );
            assert_eq!(task["verified_runtime"], json!({"mode":"task"}));
            assert!(record_observed(
                &mut task,
                &json!({"model":"helium","mode":"chat","effort":effort})
            ));
            assert_eq!(task["verification_source"], DOM_SOURCE);
            record_runtime(
                &mut task,
                &json!({"verified_runtime":{
                    "verified_mode":"task", "verified_effort":"medium", "subagent_count":0,
                    "verification_source":"runner_dom_verified"
                }}),
            );
            assert_eq!(
                task["verified_runtime"],
                json!({"model":"helium","mode":"chat","effort":effort,"subagent_count":0})
            );
            assert_eq!(task["runtime_mismatch"], true);
            assert_eq!(
                task["verified_fields"],
                json!(["model", "mode", "effort", "subagent_count"])
            );
            assert_eq!(
                task["verification_field_sources"],
                json!({
                    "model":DOM_SOURCE, "mode":DOM_SOURCE, "effort":DOM_SOURCE,
                    "subagent_count":WORKER_SOURCE
                })
            );
        }
    }

    #[test]
    fn chat_observation_is_not_rewritten_by_worker_or_a_different_observation() {
        let mut job = json!({"provider":"gemini_web", "mode":"chat",
            "requested_runtime":{"model":"carbon","mode":"chat","effort":"high"}});
        assert!(record_observed(
            &mut job,
            &json!({"model":"neon","mode":"chat"})
        ));
        assert!(!record_observed(
            &mut job,
            &json!({"mode":"chat","effort":"high"})
        ));
        assert!(!record_observed(
            &mut job,
            &json!({"model":"carbon","mode":"chat","effort":"high"})
        ));
        assert!(record_observed(
            &mut job,
            &json!({"model":"4_neon","mode":"chat","effort":"high"})
        ));
        record_runtime(
            &mut job,
            &json!({"verified_runtime":{"model":"carbon","mode":"task","effort":"low"}}),
        );
        assert_eq!(
            job["verified_runtime"],
            json!({"model":"neon","mode":"chat","effort":"high"})
        );
        assert_eq!(job["verification_source"], DOM_SOURCE);
        assert_eq!(job["runtime_mismatch"], true);
    }

    #[test]
    fn task_and_unverified_chat_never_gain_an_effort() {
        let mut task_run = task();
        assert!(record_observed(
            &mut task_run,
            &json!({"mode":"task","effort":"high"})
        ));
        assert!(!record_observed(
            &mut task_run,
            &json!({"mode":"chat","effort":"high"})
        ));
        assert_eq!(task_run["verified_runtime"], json!({"mode":"task"}));
        let mut wrong_mode = task();
        assert!(record_observed(
            &mut wrong_mode,
            &json!({"mode":"chat","effort":"high"})
        ));
        assert_eq!(wrong_mode["verified_runtime"], json!({"mode":"chat"}));
        assert_eq!(wrong_mode["runtime_mismatch"], true);

        let mut chat_run = task();
        chat_run["requested_runtime"]["mode"] = json!("chat");
        assert!(record_observed(
            &mut chat_run,
            &json!({"mode":"chat","effort":" high "})
        ));
        assert!(!record_observed(&mut chat_run, &json!({"effort":"low"})));
        assert!(!record_observed(
            &mut chat_run,
            &json!({"mode":"chat","effort":"max"})
        ));
        record_runtime(
            &mut chat_run,
            &json!({"verified_runtime":{"mode":"chat","effort":"high"}}),
        );
        assert_eq!(chat_run["verified_runtime"], json!({"mode":"chat"}));
        assert_eq!(chat_run["verified_fields"], json!(["mode"]));
    }

    #[test]
    fn old_labels_remain_readable_without_admitting_retired_models_on_new_tasks() {
        let mut fresh = task();
        let observation = json!({"model":"4_hydrogen"});
        assert!(!record_observed(&mut fresh, &observation));
        record_runtime(&mut fresh, &json!({"verified_runtime":observation}));
        assert!(fresh["verified_runtime"].is_null());
        fresh["requested_runtime"]["model"] = json!("4_hydrogen");
        assert!(record_observed(
            &mut fresh,
            &json!({"model":"4_hydrogen","mode":"task"})
        ));
        assert_eq!(fresh["verified_runtime"]["model"], "4_hydrogen");
        assert_eq!(fresh["runtime_mismatch"], false);

        let mut legacy = task();
        legacy["verified_runtime"] = json!({"model":"4_carbon"});
        legacy["verification_source"] = json!(DOM_SOURCE);
        assert!(record_observed(
            &mut legacy,
            &json!({"model":"carbon","mode":"task"})
        ));
        record_runtime(&mut legacy, &json!({"verified_runtime":{"model":"carbon"}}));
        assert_eq!(legacy["verified_runtime"]["model"], "4_carbon");
        assert_eq!(legacy["runtime_mismatch"], false);
    }
}
