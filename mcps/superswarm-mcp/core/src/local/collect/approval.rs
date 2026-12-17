use crate::phase;
use serde_json::{Value, json};

enum Observation {
    WaitingForCommand,
    WaitingForConfirmation,
    WaitingForTool,
    WaitingForCloudTool,
    AutoApproved,
    ToolApproved,
    CloudToolApproved,
    Finished(&'static str, u64),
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
            ("finished_without_complete", None) if kind.is_null() => {
                if crate::lifecycle::last_activity_at(task).is_some_and(|at| at > observed) {
                    return None;
                }
                let status = match report["nudge_status"].as_str()? {
                    "queued" => "queued",
                    "not_sent" => "not_sent",
                    "awaiting_result" => "awaiting_result",
                    "manual_review" => "manual_review",
                    "cooldown" => "cooldown",
                    "deferred" => "deferred",
                    _ => return None,
                };
                Observation::Finished(
                    status,
                    task["auto_nudge_count"].as_u64().unwrap_or_default(),
                )
            }
            ("waiting_approval", Some("sandbox_run_command")) => Observation::WaitingForCommand,
            ("waiting_approval", Some("superswarm_mcp_tool")) => Observation::WaitingForTool,
            ("waiting_approval", Some("cloud_tool_action")) => Observation::WaitingForCloudTool,
            ("waiting_approval", Some("other_confirmation")) => Observation::WaitingForConfirmation,
            ("auto_approved", Some("sandbox_run_command")) => Observation::AutoApproved,
            ("auto_approved", Some("superswarm_mcp_tool")) => Observation::ToolApproved,
            ("auto_approved", Some("cloud_tool_action")) => Observation::CloudToolApproved,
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
            Observation::Finished(status, count) => {
                return json!({
                    "outcome":"finished_without_complete", "approval_kind":null,
                    "at":self.at, "auto_count":self.auto_count, "nudge_status":status,
                    "auto_nudge_count":count
                });
            }
            Observation::WaitingForCommand => ("waiting_approval", Some("sandbox_run_command")),
            Observation::WaitingForTool => ("waiting_approval", Some("superswarm_mcp_tool")),
            Observation::WaitingForCloudTool => ("waiting_approval", Some("cloud_tool_action")),
            Observation::ToolApproved => ("auto_approved", Some("superswarm_mcp_tool")),
            Observation::CloudToolApproved => ("auto_approved", Some("cloud_tool_action")),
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
            Observation::Finished("queued", _) => Some("网页已停笔，补交提醒已排队"),
            Observation::Finished("not_sent", _) => Some("网页已停笔，补交提醒未发出"),
            Observation::Finished("awaiting_result", _) => Some("补交提醒已获发送许可，等待交卷"),
            Observation::Finished("manual_review", _) => Some("网页已停笔未交卷，请人工核查"),
            Observation::Finished(_, _) => Some("网页已停笔，等待交卷"),
            Observation::WaitingForTool => Some("等待网页确认 SuperSwarm 工具操作"),
            Observation::WaitingForCloudTool => Some("等待网页确认云端工具操作"),
            Observation::WaitingForCommand => Some("等待网页确认（运行命令）"),
            Observation::WaitingForConfirmation => Some("等待网页人工确认"),
            Observation::Clear => None,
            Observation::AutoApproved
            | Observation::ToolApproved
            | Observation::CloudToolApproved => {
                let keep_progress = task["progress"]["at"].as_u64().map_or_else(
                    || progress.is_some_and(|text| !text.is_empty()),
                    |time| time >= self.at,
                );
                (!keep_progress).then_some(match self.observation {
                    Observation::CloudToolApproved => "已自动放行云端工具操作",
                    Observation::ToolApproved => "执行器已放行 SuperSwarm 工具确认",
                    _ => "已自动放行云端沙箱运行命令确认",
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloud_tool_preview_keeps_its_kind_and_yields_to_new_progress() {
        for (outcome, preview) in [
            ("waiting_approval", "等待网页确认云端工具操作"),
            ("auto_approved", "已自动放行云端工具操作"),
        ] {
            let mut task = json!({
                "provider":"gemini_web","mode":"task","internal_phase":"claimed_by_model",
                "lease_generation":1,"lease_expires_at":300,
                "runner_approval":{"lease_generation":1,"at":100,"outcome":outcome,
                    "approval_kind":"cloud_tool_action"}
            });
            let state = ApprovalState::from_task(&task, 110).unwrap();
            assert_eq!(state.as_json()["approval_kind"], "cloud_tool_action");
            assert_eq!(state.as_json()["outcome"], outcome);
            assert_eq!(state.preview(&task, None), Some(preview));
            task["progress"] = json!({"at":111});
            assert!(
                ApprovalState::from_task(&task, 112)
                    .and_then(|state| state.preview(&task, Some("继续工作")))
                    .is_none()
            );
        }
    }

    #[test]
    fn safe_nudge_previews_do_not_keep_an_old_manual_hold() {
        let mut task = json!({
            "provider":"gemini_web","mode":"task","internal_phase":"claimed_by_model",
            "lease_generation":1,"lease_expires_at":300,"auto_nudge_count":2,
            "runner_approval":{"lease_generation":1,"at":100,"outcome":"finished_without_complete",
                "approval_kind":null,"nudge_status":"manual_review","extra":"hidden-field"}
        });
        let state = ApprovalState::from_task(&task, 110).unwrap();
        assert_eq!(state.as_json()["auto_nudge_count"], 2);
        assert!(!state.as_json().to_string().contains("hidden-field"));
        assert!(state.preview(&task, None).unwrap().contains("人工核查"));
        task["runner_approval"]["nudge_status"] = json!("unknown");
        assert!(ApprovalState::from_task(&task, 110).is_none());
        task["runner_approval"]["nudge_status"] = json!("queued");
        assert!(ApprovalState::from_task(&task, 110).is_some());
        task["last_heartbeat_at"] = json!(109);
        assert!(ApprovalState::from_task(&task, 110).is_none());
    }
}
