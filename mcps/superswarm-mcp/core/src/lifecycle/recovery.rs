use crate::{App, gemini, phase};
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
    let start = claimable_at(task)?.max(
        task["dot_first_report_rerouted_at"]
            .as_u64()
            .unwrap_or_default(),
    );
    Some(start.saturating_add(timeout * 1000))
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StopReason {
    Unclaimed,
    Refused,
    PolicyRefusal,
    Blocked,
    LeaseExpired,
    LeaseExpiredWithArtifacts,
}

impl StopReason {
    pub(crate) const RELEASE_STAGE: &'static str = "worker_release";

    pub(super) fn returned(cause: &Value) -> Option<Self> {
        [primary_error_code(cause), cause["reason_code"].as_str()]
            .into_iter()
            .flatten()
            .find_map(Self::returned_code)
    }

    fn returned_code(code: &str) -> Option<Self> {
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
            "failed"
                if task["provider"] == "gemini_web"
                    && task["error"]["code"] == "TASK_FAILED"
                    && task["error"]["stage"] == "approval_probe"
                    && task["error"]["reason_code"] == "POLICY_REFUSAL" =>
            {
                Some(Self::PolicyRefusal)
            }
            "failed" => Self::returned(&task["error"]),
            _ => None,
        }
    }

    pub(super) fn expiry(task: &Value) -> Self {
        if Self::has_artifacts(task) {
            Self::LeaseExpiredWithArtifacts
        } else {
            Self::LeaseExpired
        }
    }

    pub(crate) fn has_artifacts(task: &Value) -> bool {
        task["manifest"].as_array().map_or_else(
            || {
                task["artifact_count"]
                    .as_u64()
                    .is_some_and(|count| count > 0)
            },
            |items| !items.is_empty(),
        )
    }

    pub(crate) fn has_release_output(task: &Value) -> bool {
        Self::has_artifacts(task)
            || task["artifact_count"]
                .as_u64()
                .is_some_and(|count| count > 0)
            || task["partial_present"] == true
            || task["partial_artifacts"]
                .as_array()
                .is_some_and(|items| !items.is_empty())
            || !task["result"].is_null()
    }

    pub(super) fn platform_transient_release(cause: &Value) -> bool {
        let detail = &cause["reason_code"];
        match primary_error_code(cause) {
            Some("PLATFORM_TRANSIENT") => detail.is_null() || detail == "PLATFORM_TRANSIENT",
            Some("TASK_FAILED") => detail == "PLATFORM_TRANSIENT",
            None => cause["code"].is_null() && detail == "PLATFORM_TRANSIENT",
            _ => false,
        }
    }

    pub(crate) fn release_reason(cause: &Value) -> Option<(&'static str, &'static str)> {
        ReleaseReason::from_error(cause)
            .map(ReleaseReason::description)
            .or_else(|| match Self::returned(cause) {
                Some(Self::Refused) => Some(("WORKER_REFUSED", "执行方拒绝了任务")),
                Some(_) => None,
                None => delivery_release_reason(cause),
            })
            .or_else(|| fallback_reason(cause))
    }

    pub(super) fn may_retry_release(cause: &Value) -> bool {
        Self::returned(cause).is_none()
            && primary_error_code(cause) != Some("PLATFORM_TRANSIENT")
            && cause["reason_code"] != "PLATFORM_TRANSIENT"
            && !ReleaseReason::from_error(cause).is_some_and(ReleaseReason::requires_change)
            && delivery_release_reason(cause).is_none()
            && fallback_reason(cause).is_none()
    }

    pub(super) fn release_record(cause: &Value) -> Value {
        let code = if cause["code"] == 429 || cause == "429" {
            json!(429)
        } else if let Some(reason) = Self::returned(cause) {
            json!(reason.description().0)
        } else {
            json!(match primary_error_code(cause) {
                Some(code @ ("RATE_LIMITED" | "QUOTA_EXHAUSTED" | "ARTIFACT_CONFLICT")) => code,
                _ => "TASK_FAILED",
            })
        };
        let mut error = json!({"code":code,"stage":Self::RELEASE_STAGE});
        if let Some((reason_code, _)) = Self::release_reason(cause) {
            error["reason_code"] = json!(reason_code);
        }
        error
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
            Self::PolicyRefusal => (
                "TASK_FAILED",
                "两次巡检均确认网页拒答，自动催交已停止。请核对任务要求后再决定是否另派。",
            ),
            Self::Blocked => (
                "WORKER_BLOCKED",
                "执行方遇到阻塞，已退回。请查看最后进度和半成品后决定如何继续。",
            ),
            Self::LeaseExpired => (
                "LEASE_EXPIRED",
                "领取后未能及时续期或交卷，已释放名额，未提交文件。",
            ),
            Self::LeaseExpiredWithArtifacts => {
                ("LEASE_EXPIRED_WITH_ARTIFACTS", "租约到期（已有成品可取回）")
            }
        }
    }
}

fn primary_error_code(cause: &Value) -> Option<&str> {
    cause["code"].as_str().or_else(|| cause.as_str())
}

fn fallback_reason(cause: &Value) -> Option<(&'static str, &'static str)> {
    if !cause["reason_code"].is_null()
        || !(cause["code"].is_null() || cause["code"] == "TASK_FAILED")
    {
        return None;
    }
    let reason = cause["reason"].as_str()?;
    match reason {
        "WORKER_REFUSED" => Some(("WORKER_REFUSED", "执行方拒绝了任务")),
        "WORKER_BLOCKED" => Some(("WORKER_BLOCKED", "执行方遇到阻塞")),
        "PARTIAL_DELIVERY" | "NEEDS_LOCAL_VERIFICATION" => delivery_release_reason(&json!(reason)),
        "PLATFORM_TRANSIENT" => Some(ReleaseReason::PlatformTransient.description()),
        _ => ReleaseReason::parse(reason).map(ReleaseReason::description),
    }
}

fn delivery_release_reason(cause: &Value) -> Option<(&'static str, &'static str)> {
    [primary_error_code(cause), cause["reason_code"].as_str()]
        .into_iter()
        .flatten()
        .find_map(|code| match code {
            "PARTIAL_DELIVERY" => Some(("PARTIAL_DELIVERY", "只完成了部分交付")),
            "NEEDS_LOCAL_VERIFICATION" => Some(("NEEDS_LOCAL_VERIFICATION", "仍需在本机核验")),
            _ => None,
        })
}

#[derive(Clone, Copy)]
enum ReleaseReason {
    ModelNotSupported,
    ModelUnavailable,
    RuntimeMismatch,
    EffortUnsupported,
    SubagentStartFailed,
    AuthFailed,
    LeaseExpired,
    PlatformTransient,
}

impl ReleaseReason {
    fn from_error(cause: &Value) -> Option<Self> {
        if StopReason::platform_transient_release(cause)
            || (StopReason::returned(cause).is_some()
                && cause["reason_code"] == "PLATFORM_TRANSIENT")
        {
            return Some(Self::PlatformTransient);
        }
        let primary = primary_error_code(cause).and_then(Self::parse);
        let detail = cause["reason_code"].as_str().and_then(Self::parse);
        primary
            .filter(|reason| reason.requires_change())
            .or_else(|| detail.filter(|reason| reason.requires_change()))
            .or(primary)
            .or(detail)
    }

    fn parse(code: &str) -> Option<Self> {
        match code {
            "MODEL_NOT_SUPPORTED" => Some(Self::ModelNotSupported),
            "MODEL_UNAVAILABLE" => Some(Self::ModelUnavailable),
            "RUNTIME_MISMATCH" => Some(Self::RuntimeMismatch),
            "EFFORT_UNSUPPORTED" => Some(Self::EffortUnsupported),
            "SUBAGENT_START_FAILED" => Some(Self::SubagentStartFailed),
            "AUTH_FAILED" => Some(Self::AuthFailed),
            "LEASE_EXPIRED" => Some(Self::LeaseExpired),
            _ => None,
        }
    }

    fn requires_change(self) -> bool {
        matches!(
            self,
            Self::ModelNotSupported
                | Self::RuntimeMismatch
                | Self::EffortUnsupported
                | Self::AuthFailed
        )
    }

    fn description(self) -> (&'static str, &'static str) {
        match self {
            Self::ModelNotSupported => ("MODEL_NOT_SUPPORTED", "执行端不支持所选模型"),
            Self::ModelUnavailable => ("MODEL_UNAVAILABLE", "所选模型当前不可用"),
            Self::RuntimeMismatch => ("RUNTIME_MISMATCH", "实际运行设置与请求不一致"),
            Self::EffortUnsupported => ("EFFORT_UNSUPPORTED", "执行端不支持所选推理强度"),
            Self::SubagentStartFailed => ("SUBAGENT_START_FAILED", "子代理未能启动"),
            Self::AuthFailed => ("AUTH_FAILED", "执行端身份验证失败"),
            Self::LeaseExpired => ("LEASE_EXPIRED", "执行方报告任务租约已到期"),
            Self::PlatformTransient => ("PLATFORM_TRANSIENT", "平台暂时故障"),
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
    let is_gemini = task["provider"] == "gemini_web";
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
        let actual = if is_gemini && field != "subagent_count" {
            Some(super::verified_value(task, field)).filter(known)
        } else {
            verified
                .get(field)
                .or_else(|| verified.get(verified_alias))
                .filter(known)
        };
        let Some(actual) = actual else {
            continue;
        };
        fields.push(field);
        if let Some(wanted) = requested
            .get(field)
            .or_else(|| requested.get(requested_alias))
            .or_else(|| task.get(field))
            .filter(known)
        {
            let differs = if is_gemini && field == "model" {
                let Some(wanted) = wanted.as_str().and_then(gemini::historical) else {
                    continue;
                };
                actual.as_str().and_then(gemini::historical) != Some(wanted)
            } else {
                if is_gemini && field == "effort" && !wanted.as_str().is_some_and(gemini::effort) {
                    continue;
                }
                wanted != actual
            };
            mismatch = Some(mismatch.unwrap_or(false) || differs);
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

#[cfg(test)]
#[test]
fn compare_gemini_models_accepts_only_equivalent_old_and_new_names() {
    for (wanted, observed, mismatch) in [
        ("carbon", "4_carbon", false),
        ("4_carbon", "carbon", false),
        ("neon", "4_neon", false),
        ("4_neon", "neon", false),
        ("hydrogen", "4_hydrogen", false),
        ("4_hydrogen", "helium", true),
        ("carbon", "neon", true),
    ] {
        let task = json!({
            "provider": "gemini_web",
            "requested_runtime": {"model": wanted},
            "verified_runtime": {"model": observed},
        });
        assert_eq!(compare_runtime(&task), (Some(mismatch), vec!["model"]));
        assert_eq!(task["verified_runtime"]["model"], observed);
    }
}

#[cfg(test)]
#[test]
fn compare_gemini_effort_ignores_unverified_and_task_effort() {
    let mut task = json!({
        "provider":"gemini_web",
        "requested_runtime":{"mode":"chat","effort":"high"},
        "verified_runtime":{"mode":"chat","effort":"low"},
        "verification_field_sources":{"mode":"runner_dom_verified","effort":"runner_dom_verified"},
    });
    assert_eq!(compare_runtime(&task), (Some(true), vec!["mode", "effort"]));
    task["verification_field_sources"]["effort"] = json!("worker_report");
    assert_eq!(compare_runtime(&task), (Some(false), vec!["mode"]));
    task.as_object_mut()
        .unwrap()
        .remove("verification_field_sources");
    assert_eq!(compare_runtime(&task), (Some(false), vec!["mode"]));
    task["verification_source"] = json!("runner_dom_verified");
    assert_eq!(compare_runtime(&task), (Some(true), vec!["mode", "effort"]));
    task["requested_runtime"]["mode"] = json!("task");
    task["verified_runtime"]["mode"] = json!("task");
    assert_eq!(compare_runtime(&task), (Some(false), vec!["mode"]));
}
