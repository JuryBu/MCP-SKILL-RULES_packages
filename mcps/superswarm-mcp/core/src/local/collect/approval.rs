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
    Transient(&'static str, u64),
    Refusal(bool),
    Manual {
        outcome: &'static str,
        status: &'static str,
        sequence: u64,
        auto_nudge_count: u64,
    },
    Clear,
}

fn manual_follow_up(task: &Value, generation: u64, observed: u64) -> Option<(&'static str, u64)> {
    let manual = &task["manual_follow_up"];
    let sequence = manual["message_seq"].as_u64().filter(|value| *value > 0)?;
    let stopped = manual["observed_at"].as_u64()?;
    if manual["lease_generation"] != generation
        || task["last_auto_nudge_seq"] == sequence
        || stopped > observed
        || crate::lifecycle::last_activity_at(task).is_some_and(|last| last > stopped)
    {
        return None;
    }
    let steer = task["steers"]
        .as_array()?
        .iter()
        .find(|steer| steer["message_seq"] == sequence)?;
    let op_id = steer["op_id"].as_str()?;
    let gate = &task["runner_gates"][sequence.to_string().as_str()];
    if !gate.is_null() && gate["op_id"] != op_id {
        return None;
    }
    let permitted = gate["send_permitted_at"].is_u64();
    let status = match steer["delivery_route"].as_str()? {
        "pending_steers" if !permitted => {
            let heartbeat_seq = steer["heartbeat_seq"].as_u64().unwrap_or(sequence);
            if task["steer_lease_generation"] == generation
                && task["acknowledged_steer_seq"]
                    .as_u64()
                    .is_some_and(|ack| ack >= heartbeat_seq)
            {
                return None;
            }
            "manual_pending_steer"
        }
        "follow_up" if gate.is_null() => "manual_queued",
        "follow_up" if gate["route"] == "follow_up" => match (gate["stage"].as_str()?, permitted) {
            ("reserved" | "dispatching", false) => "manual_queued",
            ("send_permitted", true) => "manual_send_permitted",
            ("prompt_sent_unconfirmed", true) => "manual_sent_unconfirmed",
            ("dispatch_failed" | "slot_paused", false) | ("reconcile_confirmed_failed", true) => {
                "manual_not_sent"
            }
            _ => return None,
        },
        _ => return None,
    };
    Some((status, sequence))
}

fn manual_hint(status: &str) -> Option<&'static str> {
    match status {
        "manual_queued" => Some("手动催活已排队"),
        "manual_send_permitted" => Some("手动催活已获发送许可，尚未确认发出"),
        "manual_sent_unconfirmed" => Some("执行器报告手动催活已发出，尚未确认模型收到"),
        "manual_pending_steer" => Some("网页未发送，手动催活已转为等待模型取消息"),
        "manual_not_sent" => Some("手动催活未从网页发出"),
        _ => None,
    }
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
        let count = task["auto_nudge_count"].as_u64().unwrap_or_default();
        let observation = match (report["outcome"].as_str()?, kind.as_str()) {
            ("policy_refusal", None)
                if kind.is_null()
                    && task["policy_refusal_count"] == 1
                    && report["message_seq"] == task["message_seq"]
                    && report["activity_at"].as_u64()
                        == crate::lifecycle::last_activity_at(task) =>
            {
                Observation::Refusal(report["input_unconfirmed"] == true)
            }
            (
                outcome @ ("finished_without_complete" | "platform_transient_error" | "clear"),
                None,
            ) if kind.is_null() => {
                if let Some((status, sequence)) = manual_follow_up(task, generation, observed) {
                    Observation::Manual {
                        outcome: match outcome {
                            "clear" => "clear",
                            "platform_transient_error" => "platform_transient_error",
                            _ => "finished_without_complete",
                        },
                        status,
                        sequence,
                        auto_nudge_count: count,
                    }
                } else if outcome == "clear" {
                    Observation::Clear
                } else {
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
                    if outcome == "platform_transient_error" {
                        Observation::Transient(status, count)
                    } else {
                        Observation::Finished(status, count)
                    }
                }
            }
            ("waiting_approval", Some("sandbox_run_command")) => Observation::WaitingForCommand,
            ("waiting_approval", Some("superswarm_mcp_tool")) => Observation::WaitingForTool,
            ("waiting_approval", Some("cloud_tool_action")) => Observation::WaitingForCloudTool,
            ("waiting_approval", Some("other_confirmation")) => Observation::WaitingForConfirmation,
            ("auto_approved", Some("sandbox_run_command")) => Observation::AutoApproved,
            ("auto_approved", Some("superswarm_mcp_tool")) => Observation::ToolApproved,
            ("auto_approved", Some("cloud_tool_action")) => Observation::CloudToolApproved,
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
            Observation::Refusal(unconfirmed) => {
                return json!({
                    "outcome":"policy_refusal", "approval_kind":null, "at":self.at,
                    "auto_count":self.auto_count,"policy_refusal_count":1,"input_unconfirmed":unconfirmed
                });
            }
            Observation::Transient(status, count) => {
                return json!({
                    "outcome":"platform_transient_error", "approval_kind":null,
                    "at":self.at, "auto_count":self.auto_count, "nudge_status":status,
                    "auto_nudge_count":count
                });
            }
            Observation::Finished(status, count) => {
                return json!({
                    "outcome":"finished_without_complete", "approval_kind":null,
                    "at":self.at, "auto_count":self.auto_count, "nudge_status":status,
                    "auto_nudge_count":count
                });
            }
            Observation::Manual {
                outcome,
                status,
                sequence,
                auto_nudge_count,
            } => {
                return json!({
                    "outcome":outcome, "approval_kind":null,
                    "at":self.at, "auto_count":self.auto_count, "nudge_status":status,
                    "auto_nudge_count":auto_nudge_count, "manual_message_seq":sequence,
                    "hint":manual_hint(status)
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
            Observation::Refusal(false) => Some("网页首次提示拒答，等待独立复核"),
            Observation::Refusal(true) => Some("网页提示拒答，补充消息尚未确认送达"),
            Observation::Transient("queued", _) => Some("网页临时报错，恢复提醒已排队"),
            Observation::Transient("not_sent", _) => Some("网页临时报错，恢复提醒未发出"),
            Observation::Transient("manual_review", _) => {
                Some("网页临时报错，自动恢复已达上限，请人工核查")
            }
            Observation::Transient("awaiting_result", _) => {
                Some("网页临时报错，恢复提醒已获发送许可")
            }
            Observation::Transient(_, _) => Some("网页临时报错，等待恢复"),
            Observation::Finished("queued", _) => Some("网页已停笔，补交提醒已排队"),
            Observation::Finished("not_sent", _) => Some("网页已停笔，补交提醒未发出"),
            Observation::Finished("awaiting_result", _) => Some("补交提醒已获发送许可，等待交卷"),
            Observation::Finished("manual_review", _) => Some("网页已停笔未交卷，请人工核查"),
            Observation::Finished(_, _) => Some("网页已停笔，等待交卷"),
            Observation::Manual { status, .. } => manual_hint(status),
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
