use super::READY;
use serde::Serialize;
use serde_json::{Value, json};

const STAGES: [&str; 5] = [
    "ready",
    "progress_35",
    "progress_85",
    "progress_other",
    "terminal",
];
const EFFORTS: [&str; 7] = [
    "low",
    "medium",
    "high",
    "max",
    "xhigh",
    "persistent",
    "ultra",
];

#[derive(Default, Serialize)]
struct Evidence {
    missing_fields: Vec<&'static str>,
    conflict_fields: Vec<&'static str>,
    matched_fields: Vec<&'static str>,
    observed_effort: Option<&'static str>,
}

impl Evidence {
    fn check<Observed: Copy>(
        &mut self,
        field: &'static str,
        reported: [Option<Observed>; 2],
        expected: Option<Observed>,
        equivalent: impl Fn(Observed, Observed) -> bool,
    ) -> Option<Observed> {
        let mut reports = reported.into_iter().flatten();
        let Some(actual) = reports.next() else {
            self.missing_fields.push(field);
            return None;
        };
        if reports.any(|other| !equivalent(actual, other)) {
            self.conflict_fields.push(field);
            return None;
        }
        if let Some(expected) = expected {
            if equivalent(actual, expected) {
                self.matched_fields.push(field);
            } else {
                self.conflict_fields.push(field);
            }
        }
        Some(actual)
    }
}

fn label(value: &Value) -> Option<&str> {
    let label = value.as_str()?.trim();
    (!label.is_empty() && !label.eq_ignore_ascii_case("unknown")).then_some(label)
}

fn model_matches(actual: &str, expected: &str) -> bool {
    fn key(label: &str) -> impl Iterator<Item = u8> + '_ {
        label
            .bytes()
            .filter(|byte| !matches!(*byte, b' ' | b'-' | b'_'))
            .map(|byte| byte.to_ascii_lowercase())
    }
    key(actual).eq(key(expected))
}

fn supported_effort(actual: &str, model: Option<&str>) -> Option<&'static str> {
    let effort = EFFORTS
        .into_iter()
        .find(|known| known.eq_ignore_ascii_case(actual))?;
    if let Some(model) = model {
        let model: String = model
            .chars()
            .filter(|character| character.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect();
        let modern = matches!(model.as_str(), "gpt62astra" | "gpt62sol");
        if (modern && effort == "persistent") || (!modern && effort == "xhigh") {
            return None;
        }
    }
    Some(effort)
}

fn stage_has_field(stage: &Value, list: &str, field: &str) -> bool {
    stage[list]
        .as_array()
        .is_some_and(|fields| fields.iter().any(|name| name == field))
}

pub(crate) fn observe_runtime(task: &mut Value, args: &Value, terminal: bool) {
    let long = task["sample_kind"] == "dot_result_long";
    let requested = &task["requested_runtime"];
    let actual = &args["verified_runtime"];
    let requested_label = |field: &str, alias: &str| {
        label(&requested[field])
            .or_else(|| label(&requested[alias]))
            .or_else(|| label(&task[field]))
    };
    let reported_labels = |field: &str, alias: &str| [label(&actual[field]), label(&actual[alias])];
    let mut report = Evidence::default();
    let requested_model = requested_label("model", "requested_model");
    let reported_model = report.check(
        "model",
        reported_labels("model", "verified_model"),
        requested_model,
        model_matches,
    );
    let requested_effort = requested_label("effort", "requested_effort");
    if [&actual["effort"], &actual["verified_effort"]]
        .into_iter()
        .any(|value| !value.is_null() && !value.is_string())
    {
        report.conflict_fields.push("effort");
    } else if let Some(effort) = report.check(
        "effort",
        reported_labels("effort", "verified_effort"),
        requested_effort,
        str::eq_ignore_ascii_case,
    ) {
        report.observed_effort = supported_effort(effort, requested_model.or(reported_model));
        if report.observed_effort.is_none() {
            if !report.conflict_fields.contains(&"effort") {
                report.conflict_fields.push("effort");
            }
        } else if requested_effort.is_none() {
            report.matched_fields.push("effort");
        }
    }
    let providers = reported_labels("provider", "verified_provider");
    if providers.iter().any(Option::is_some) {
        report.check(
            "provider",
            providers,
            Some("dot"),
            str::eq_ignore_ascii_case,
        );
    }
    if !long || terminal {
        report.check(
            "subagent_count",
            [
                actual["subagent_count"].as_u64(),
                actual["verified_subagent_count"].as_u64(),
            ],
            Some(if long { 1 } else { 0 }),
            |actual, expected| actual == expected,
        );
    }
    let stage = if terminal {
        "terminal"
    } else if args["summary"] == READY {
        "ready"
    } else {
        match args["percent"].as_u64() {
            Some(35) => "progress_35",
            Some(85) => "progress_85",
            _ => "progress_other",
        }
    };
    if !task["sample_runtime_evidence"].is_object() {
        task["sample_runtime_evidence"] = json!({});
    }
    let previous_mismatch = task["sample_fault"] == "runtime_mismatch";
    let evidence = &mut task["sample_runtime_evidence"];
    if let Some(effort) = report.observed_effort
        && STAGES.iter().any(|previous| {
            evidence[*previous]["observed_effort"]
                .as_str()
                .is_some_and(|previous| previous != effort)
        })
        && !report.conflict_fields.contains(&"effort")
    {
        report.conflict_fields.push("effort");
    }
    for field in ["model", "effort", "provider", "subagent_count"] {
        if stage_has_field(&evidence[stage], "conflict_fields", field)
            && !report.conflict_fields.contains(&field)
        {
            report.conflict_fields.push(field);
        }
    }
    report
        .matched_fields
        .retain(|field| !report.conflict_fields.contains(field));
    evidence[stage] = json!(report);
    let relevant: &[&str] = if long { &["terminal"] } else { &STAGES };
    let matches = |field| {
        relevant
            .iter()
            .any(|stage| stage_has_field(&evidence[*stage], "matched_fields", field))
    };
    let matching_model = matches("model")
        && !relevant
            .iter()
            .any(|stage| stage_has_field(&evidence[*stage], "conflict_fields", "model"));
    let effort = relevant
        .iter()
        .find_map(|stage| evidence[*stage]["observed_effort"].as_str());
    let effort = effort.filter(|effort| {
        STAGES.iter().all(|stage| {
            evidence[*stage]["observed_effort"]
                .as_str()
                .is_none_or(|other| other == *effort)
        })
    });
    let runtime_conflict = previous_mismatch
        || STAGES.iter().any(|stage| {
            evidence[*stage]["conflict_fields"]
                .as_array()
                .is_some_and(|fields| !fields.is_empty())
        });
    let verified = !runtime_conflict
        && matching_model
        && effort.is_some()
        && matches("effort")
        && (long
            || ["progress_35", "progress_85"].iter().all(|stage| {
                ["model", "effort", "subagent_count"]
                    .iter()
                    .all(|field| stage_has_field(&evidence[*stage], "matched_fields", field))
            }))
        && matches("subagent_count");
    let effort = json!(effort);
    task["sample_model_reported"] = json!(matching_model);
    task["sample_verified_effort"] = effort;
    task["sample_runtime_verified"] = json!(verified);
    if runtime_conflict && task["sample_fault"].is_null() {
        task["sample_fault"] = json!("runtime_mismatch");
    }
}
