use crate::{App, phase};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

pub(super) fn claimable_at(task: &Value) -> Option<u64> {
    let created = task["created_at"].as_u64()?;
    Some(
        task["available_at"]
            .as_u64()
            .unwrap_or(created)
            .max(created),
    )
}

pub(crate) fn claim_deadline(app: &App, task: &Value) -> Option<u64> {
    if task["provider"] != "dot" || phase(task) != "queued" {
        return None;
    }
    let timeout = app.config["dot_unclaimed_timeout_sec"]
        .as_u64()
        .unwrap_or(900)
        .clamp(30, 86400);
    Some(claimable_at(task)?.saturating_add(timeout * 1000))
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StopReason {
    Unclaimed,
    Refused,
    Blocked,
    LeaseExpired,
    LeaseExpiredWithArtifacts,
}

impl StopReason {
    pub(super) fn returned(cause: &Value) -> Option<Self> {
        let code = cause["code"].as_str().or_else(|| cause.as_str())?;
        match code {
            "WORKER_REFUSED" | "TASK_REFUSED" | "REFUSED" | "DECLINED" => Some(Self::Refused),
            "WORKER_BLOCKED" | "TASK_BLOCKED" | "BLOCKED" => Some(Self::Blocked),
            _ => None,
        }
    }

    pub(crate) fn from_task(task: &Value) -> Option<Self> {
        match phase(task) {
            "expired" if task["error"]["code"] == "DOT_UNCLAIMED" => Some(Self::Unclaimed),
            "expired" => Some(Self::expiry(task)),
            "failed" => Self::returned(&task["error"]),
            _ => None,
        }
    }

    pub(super) fn expiry(task: &Value) -> Self {
        if task["manifest"]
            .as_array()
            .is_some_and(|items| !items.is_empty())
        {
            Self::LeaseExpiredWithArtifacts
        } else {
            Self::LeaseExpired
        }
    }

    pub(crate) fn description(self) -> (&'static str, &'static str) {
        match self {
            Self::Unclaimed => (
                "DOT_UNCLAIMED",
                "等待领取超时，名额已释放，未自动重派。请核对队列订阅与接单状态。",
            ),
            Self::Refused => (
                "WORKER_REFUSED",
                "执行方拒绝了任务，已退回。请查看进度说明和已提交文件。",
            ),
            Self::Blocked => (
                "WORKER_BLOCKED",
                "执行方遇到阻塞，已退回。请查看最后进度和半成品后决定如何继续。",
            ),
            Self::LeaseExpired => (
                "LEASE_EXPIRED",
                "领取后未能及时续期或交卷，已释放名额。已提交的文件仍可取回。",
            ),
            Self::LeaseExpiredWithArtifacts => {
                ("LEASE_EXPIRED_WITH_ARTIFACTS", "租约到期（已有成品可取回）")
            }
        }
    }
}

pub(crate) const GEMINI_MAX_SUBAGENTS: u64 = 10;

#[derive(Clone, Copy)]
pub(crate) enum GeminiParallelism {
    Auto,
    Hint(u64),
}

impl GeminiParallelism {
    pub(crate) fn from_record(record: &Value) -> Option<Self> {
        let provider = record["provider"]
            .as_str()
            .or_else(|| record["requested_runtime"]["provider"].as_str());
        let mode = record["mode"]
            .as_str()
            .or_else(|| record["requested_runtime"]["mode"].as_str());
        if (provider, mode) != (Some("gemini_web"), Some("task")) {
            return None;
        }
        let policy = &record["gemini_parallelism"];
        let max = policy["max"].as_u64()?;
        match policy["kind"].as_str()? {
            "auto" if max == GEMINI_MAX_SUBAGENTS => Some(Self::Auto),
            "hint" if (1..=GEMINI_MAX_SUBAGENTS).contains(&max) => Some(Self::Hint(max)),
            _ => None,
        }
    }

    pub(crate) fn as_json(self) -> Value {
        match self {
            Self::Auto => json!({"kind": "auto", "max": GEMINI_MAX_SUBAGENTS}),
            Self::Hint(max) => json!({"kind": "hint", "max": max}),
        }
    }

    pub(crate) fn suggested(self) -> Option<u64> {
        match self {
            Self::Auto => None,
            Self::Hint(max) => Some(max),
        }
    }

    pub(crate) fn limit_exceeded(self, verified_count: Option<u64>) -> Option<bool> {
        verified_count.map(|count| count > self.suggested().unwrap_or(GEMINI_MAX_SUBAGENTS))
    }
}

pub(crate) fn compare_runtime(task: &Value) -> (Option<bool>, Vec<&'static str>) {
    let requested = &task["requested_runtime"];
    let verified = &task["verified_runtime"];
    let has_gemini_policy = GeminiParallelism::from_record(task).is_some();
    let mut fields = Vec::new();
    let mut mismatch = None;
    for (field, requested_alias, verified_alias) in [
        ("model", "requested_model", "verified_model"),
        ("mode", "requested_mode", "verified_mode"),
        ("effort", "requested_effort", "verified_effort"),
        (
            "subagent_count",
            "requested_subagent_count",
            "verified_subagent_count",
        ),
    ] {
        if field == "subagent_count" && has_gemini_policy {
            if super::verified_value(task, field).is_u64() {
                fields.push(field);
            }
            continue;
        }
        let known = |value: &&Value| {
            if field == "subagent_count" {
                value.is_u64()
            } else {
                value.as_str().is_some_and(|label| {
                    !label.trim().is_empty() && !label.trim().eq_ignore_ascii_case("unknown")
                })
            }
        };
        let Some(actual) = verified
            .get(field)
            .or_else(|| verified.get(verified_alias))
            .filter(known)
        else {
            continue;
        };
        fields.push(field);
        if let Some(wanted) = requested
            .get(field)
            .or_else(|| requested.get(requested_alias))
            .or_else(|| task.get(field))
            .filter(known)
        {
            mismatch = Some(mismatch.unwrap_or(false) || wanted != actual);
        }
    }
    (mismatch, fields)
}

#[cfg(test)]
#[test]
fn gemini_parallelism_is_not_a_runtime_equality_requirement() {
    let mut task = json!({
        "provider": "gemini_web", "mode": "task", "gemini_parallelism": {"kind": "hint", "max": 8},
        "requested_runtime": {"model": "4_carbon", "subagent_count": 8},
        "verified_runtime": {"model": "4_carbon", "subagent_count": 3},
        "verification_source": "mixed",
        "verification_field_sources": {"model": "runner_dom_verified", "subagent_count": "worker_report"},
    });
    let policy = GeminiParallelism::from_record(&task).expect("应识别新策略");
    for (actual, expected) in [(0, false), (3, false), (8, false), (9, true)] {
        task["verified_runtime"]["subagent_count"] = json!(actual);
        assert_eq!(
            compare_runtime(&task),
            (Some(false), vec!["model", "subagent_count"])
        );
        assert_eq!(
            policy.limit_exceeded(task["verified_runtime"]["subagent_count"].as_u64()),
            Some(expected)
        );
    }
    task["verified_runtime"] = json!({"subagent_count": 3});
    assert_eq!(compare_runtime(&task), (None, vec!["subagent_count"]));
    task["verified_runtime"] = json!({"subagent_count": "unknown"});
    assert_eq!(compare_runtime(&task), (None, vec![]));
    assert_eq!(policy.limit_exceeded(None), None);

    task["verified_runtime"] = json!({"model": "4_neon", "subagent_count": 3});
    assert_eq!(
        compare_runtime(&task),
        (Some(true), vec!["model", "subagent_count"])
    );
    task["verification_field_sources"]["subagent_count"] = json!("runner_dom_verified");
    assert_eq!(compare_runtime(&task), (Some(true), vec!["model"]));

    task["verified_runtime"] = json!({"model": "4_carbon", "subagent_count": 3});
    task["gemini_parallelism"] = Value::Null;
    assert_eq!(
        compare_runtime(&task),
        (Some(true), vec!["model", "subagent_count"])
    );
}
