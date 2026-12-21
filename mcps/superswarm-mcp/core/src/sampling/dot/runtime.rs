use super::{READY, Tokenizer};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

const STAGES: [&str; 5] = [
    "ready",
    "progress_35",
    "progress_85",
    "progress_other",
    "terminal",
];
const MEASURED_PROGRESS: [&str; 2] = ["progress_35", "progress_85"];
const PLATFORM_RECEIPT: &str = "platform_receipt";
const WORKER_REPORT: &str = "worker_report";

#[derive(Default, Serialize)]
struct Evidence {
    missing_fields: Vec<&'static str>,
    conflict_fields: Vec<&'static str>,
    matched_fields: Vec<&'static str>,
    observed_effort: Option<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    verification_field_sources: BTreeMap<&'static str, &'static str>,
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

fn unknown(value: &Value) -> bool {
    value.is_null() || (value.is_string() && label(value).is_none())
}

fn stage_has_field(stage: &Value, list: &str, field: &str) -> bool {
    stage[list]
        .as_array()
        .is_some_and(|fields| fields.iter().any(|name| name == field))
}

pub(crate) fn observe_runtime(task: &mut Value, args: &Value, terminal: bool) {
    let long = task["sample_kind"] == "dot_result_long";
    let new_contract = Tokenizer::read(task) == Some(Tokenizer::TokEstV2);
    let dispatcher = new_contract && long && !terminal && args["summary"] == READY;
    let requested = &task["requested_runtime"];
    let actual = &args["verified_runtime"];
    let requested_label = |field: &str, alias: &str| {
        label(&requested[field])
            .or_else(|| label(&requested[alias]))
            .or_else(|| label(&task[field]))
    };
    let reported_labels = |field: &str, alias: &str| [label(&actual[field]), label(&actual[alias])];
    let malformed_label = |field: &str, alias: &str| {
        [&actual[field], &actual[alias]]
            .into_iter()
            .any(|value| !value.is_null() && !value.is_string())
    };
    let mut report = Evidence::default();
    let requested_model = if dispatcher {
        None
    } else {
        requested_label("model", "requested_model")
    };
    let reported_model = if new_contract && malformed_label("model", "verified_model") {
        report.conflict_fields.push("model");
        None
    } else {
        report.check(
            "model",
            reported_labels("model", "verified_model"),
            requested_model,
            model_matches,
        )
    };
    let requested_effort = if dispatcher {
        None
    } else if new_contract {
        task.get("requested_effort")
            .map_or_else(|| label(&requested["requested_effort"]), label)
    } else {
        requested_label("effort", "requested_effort")
    };
    if malformed_label("effort", "verified_effort") {
        report.conflict_fields.push("effort");
    } else if let Some(effort) = report.check(
        "effort",
        reported_labels("effort", "verified_effort"),
        requested_effort,
        str::eq_ignore_ascii_case,
    ) {
        let effort = effort.to_ascii_lowercase();
        if let Some(model) = reported_model.or(requested_model)
            && crate::local::validate_dot_effort(model, &effort).is_ok()
        {
            report.observed_effort = Some(effort);
            if requested_effort.is_none() && !new_contract {
                report.matched_fields.push("effort");
            }
        } else if reported_model.or(requested_model).is_some() {
            if !report.conflict_fields.contains(&"effort") {
                report.conflict_fields.push("effort");
            }
        }
    }
    let providers = reported_labels("provider", "verified_provider");
    if new_contract && malformed_label("provider", "verified_provider") {
        report.conflict_fields.push("provider");
    } else if providers.iter().any(Option::is_some) {
        report.check(
            "provider",
            providers,
            Some("dot"),
            str::eq_ignore_ascii_case,
        );
    }
    if !long || terminal {
        let counts = [
            &actual["subagent_count"],
            &actual["verified_subagent_count"],
        ];
        if new_contract
            && counts
                .iter()
                .any(|value| !unknown(value) && !value.is_u64())
        {
            report.conflict_fields.push("subagent_count");
        } else {
            report.check(
                "subagent_count",
                counts.map(Value::as_u64),
                Some(if long { 1 } else { 0 }),
                |actual, expected| actual == expected,
            );
        }
    }
    if new_contract {
        let source = if actual["verification_source"] == PLATFORM_RECEIPT {
            PLATFORM_RECEIPT
        } else {
            WORKER_REPORT
        };
        for (field, alias) in [("model", "verified_model"), ("effort", "verified_effort")] {
            if reported_labels(field, alias).iter().any(Option::is_some) {
                report.verification_field_sources.insert(field, source);
            }
        }
        if (!long || terminal)
            && (actual["subagent_count"].is_u64() || actual["verified_subagent_count"].is_u64())
        {
            report
                .verification_field_sources
                .insert("subagent_count", WORKER_REPORT);
        }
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
    let previous_mismatch =
        task["sample_fault"] == "runtime_mismatch" || task["sample_runtime_mismatch"] == true;
    let evidence = &mut task["sample_runtime_evidence"];
    let same_writer: &[&str] = if new_contract && long {
        if terminal { &["terminal"] } else { &["ready"] }
    } else {
        &STAGES
    };
    if let Some(effort) = report.observed_effort.as_deref()
        && same_writer.iter().any(|previous| {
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
    let relevant: &[&str] = if long {
        &["terminal"]
    } else if new_contract {
        &MEASURED_PROGRESS
    } else {
        &STAGES
    };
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
    let effort_stages = if new_contract && long {
        relevant
    } else {
        &STAGES
    };
    let effort = effort.filter(|effort| {
        effort_stages.iter().all(|stage| {
            evidence[*stage]["observed_effort"]
                .as_str()
                .is_none_or(|other| other == *effort)
        }) && (!new_contract
            || relevant
                .iter()
                .all(|stage| evidence[*stage]["observed_effort"].as_str() == Some(*effort)))
    });
    let identity_stages = if new_contract && long {
        relevant
    } else {
        &STAGES
    };
    let runtime_conflict = previous_mismatch
        || identity_stages.iter().any(|stage| {
            evidence[*stage]["conflict_fields"]
                .as_array()
                .is_some_and(|fields| !fields.is_empty())
        });
    let legacy_verified = matching_model
        && effort.is_some()
        && matches("effort")
        && (long
            || MEASURED_PROGRESS.iter().all(|stage| {
                ["model", "effort", "subagent_count"]
                    .iter()
                    .all(|field| stage_has_field(&evidence[*stage], "matched_fields", field))
            }))
        && matches("subagent_count");
    let receipt_verified = effort.is_some()
        && relevant.iter().all(|stage| {
            let evidence = &evidence[*stage];
            stage_has_field(evidence, "matched_fields", "model")
                && evidence["verification_field_sources"]["model"] == PLATFORM_RECEIPT
                && evidence["verification_field_sources"]["effort"] == PLATFORM_RECEIPT
        });
    let verified = !runtime_conflict
        && if new_contract {
            receipt_verified
        } else {
            legacy_verified
        };
    let effort = json!(effort);
    task["sample_model_reported"] = json!(matching_model);
    task["sample_verified_effort"] = effort;
    task["sample_runtime_verified"] = json!(verified);
    task["sample_runtime_mismatch"] = json!(runtime_conflict);
    if runtime_conflict && task["sample_fault"].is_null() {
        task["sample_fault"] = json!("runtime_mismatch");
    }
}
