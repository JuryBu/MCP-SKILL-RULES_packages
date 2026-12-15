use crate::{App, phase};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(test)]
mod tests;

pub(crate) fn claim_deadline(app: &App, task: &Value) -> Option<u64> {
    if task["provider"] != "dot" || phase(task) != "queued" {
        return None;
    }
    let timeout = app.config["dot_unclaimed_timeout_sec"]
        .as_u64()
        .unwrap_or(900)
        .clamp(30, 86400);
    let created = task["created_at"].as_u64()?;
    let ready = task["available_at"]
        .as_u64()
        .unwrap_or(created)
        .max(created);
    Some(ready.saturating_add(timeout * 1000))
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StopReason {
    Unclaimed,
    Refused,
    Blocked,
    LeaseExpired,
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
            "expired" => Some(Self::LeaseExpired),
            "failed" => Self::returned(&task["error"]),
            _ => None,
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
        }
    }
}

pub(crate) fn compare_runtime(task: &Value) -> (Option<bool>, Vec<&'static str>) {
    let requested = &task["requested_runtime"];
    let verified = &task["verified_runtime"];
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
