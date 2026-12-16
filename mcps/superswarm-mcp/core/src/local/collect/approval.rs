use crate::phase;
use serde_json::{Value, json};

enum Observation {
    WaitingForCommand,
    WaitingForConfirmation,
    AutoApproved,
    Clear,
}

pub(super) struct ApprovalState {
    observation: Observation,
    at: u64,
    auto_count: u64,
}

impl ApprovalState {
    pub(super) fn from_task(task: &Value, at: u64) -> Option<Self> {
        if task["provider"] != "gemini_web"
            || task["mode"] != "task"
            || phase(task) != "claimed_by_model"
            || task["lease_expires_at"].as_u64()? <= at
        {
            return None;
        }
        let generation = task["lease_generation"]
            .as_u64()
            .filter(|value| *value != 0)?;
        let report = &task["runner_approval"];
        if report["lease_generation"].as_u64()? != generation {
            return None;
        }
        let observed = report["at"].as_u64()?;
        if report["outcome"] == "waiting_approval"
            && task["progress"]["at"]
                .as_u64()
                .is_some_and(|updated| updated > observed)
        {
            return None;
        }
        let kind = report.get("approval_kind")?;
        let observation = match (report["outcome"].as_str()?, kind.as_str()) {
            ("waiting_approval", Some("sandbox_run_command")) => Observation::WaitingForCommand,
            ("waiting_approval", Some("other_confirmation")) => Observation::WaitingForConfirmation,
            ("auto_approved", Some("sandbox_run_command")) => Observation::AutoApproved,
            ("clear", None) if kind.is_null() => Observation::Clear,
            _ => return None,
        };
        Some(Self {
            observation,
            at: observed,
            auto_count: task["approval_auto_count"].as_u64().unwrap_or_default(),
        })
    }

    pub(super) fn as_json(&self) -> Value {
        let (outcome, kind) = match self.observation {
            Observation::WaitingForCommand => ("waiting_approval", Some("sandbox_run_command")),
            Observation::WaitingForConfirmation => ("waiting_approval", Some("other_confirmation")),
            Observation::AutoApproved => ("auto_approved", Some("sandbox_run_command")),
            Observation::Clear => ("clear", None),
        };
        json!({
            "outcome": outcome, "approval_kind": kind, "at": self.at, "auto_count": self.auto_count,
        })
    }

    pub(super) fn preview(&self, task: &Value, progress: Option<&str>) -> Option<&'static str> {
        match self.observation {
            Observation::WaitingForCommand => Some("等待网页确认（运行命令）"),
            Observation::WaitingForConfirmation => Some("等待网页人工确认"),
            Observation::Clear => None,
            Observation::AutoApproved => {
                let keep_progress = task["progress"]["at"].as_u64().map_or_else(
                    || progress.is_some_and(|text| !text.is_empty()),
                    |time| time >= self.at,
                );
                (!keep_progress).then_some("已自动放行云端沙箱运行命令确认")
            }
        }
    }
}
