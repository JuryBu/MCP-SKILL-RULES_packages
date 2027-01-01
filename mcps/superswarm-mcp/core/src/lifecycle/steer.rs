use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum State {
    NotOffered,
    OfferedUnconfirmed,
    Confirmed,
    Unknown,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(crate) struct SteerDelivery {
    message_seq: u64,
    last_offered: u64,
    last_acknowledged: u64,
    state: State,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    previous_lease: bool,
}

impl SteerDelivery {
    pub(crate) fn from_task(task: &Value) -> Option<Self> {
        if task["provider"] != "dot" {
            return None;
        }
        let message_seq = task["message_seq"].as_u64().filter(|seq| *seq > 0)?;
        let offered = task["delivered_steer_seq"].as_u64();
        let acknowledged = task["acknowledged_steer_seq"].as_u64();
        let last_offered = offered.unwrap_or_default();
        let last_acknowledged = acknowledged.unwrap_or_default();
        let generation = task["lease_generation"].as_u64();
        let source = task["steer_lease_generation"].as_u64();
        let last_queued = task["steers"]
            .as_array()
            .and_then(|steers| steers.last())
            .and_then(|steer| steer["message_seq"].as_u64());
        let state = if generation.is_none()
            || (last_offered < message_seq && last_queued != Some(message_seq))
            || last_acknowledged > last_offered
            || last_offered > message_seq
            || (offered.is_none() && !task["delivered_steer_seq"].is_null())
            || (acknowledged.is_none() && !task["acknowledged_steer_seq"].is_null())
            || (last_offered > 0
                && !source
                    .zip(generation)
                    .is_some_and(|(old, current)| old > 0 && old <= current))
        {
            State::Unknown
        } else if last_offered < message_seq {
            State::NotOffered
        } else if last_acknowledged < message_seq {
            State::OfferedUnconfirmed
        } else {
            State::Confirmed
        };
        let previous_lease = last_offered > 0
            && state != State::Unknown
            && source
                .zip(generation)
                .is_some_and(|(old, current)| old > 0 && old < current);
        Some(Self {
            message_seq,
            last_offered,
            last_acknowledged,
            state,
            previous_lease,
        })
    }

    pub(crate) fn compact(task: &Value) -> Value {
        let Some(delivery) = Self::from_task(task) else {
            return Value::Null;
        };
        let mut result = json!({"state":delivery.state});
        if delivery.previous_lease {
            result["previous_lease"] = json!(true);
        }
        if delivery.message_seq > 1 {
            result["message_seq"] = json!(delivery.message_seq);
            result["last_offered"] = json!(delivery.last_offered);
            result["last_acknowledged"] = json!(delivery.last_acknowledged);
        }
        result
    }

    pub(crate) fn view(self) -> Value {
        let mut view = json!(self);
        view["confirmed"] = json!(self.state == State::Confirmed);
        view["note"] = json!(self.note());
        view
    }

    pub(crate) fn note(self) -> String {
        if self.state == State::Unknown {
            return "追加要求的送达记录不完整，请核对结果。".into();
        }
        let mut parts = Vec::new();
        let mut range = |start: u64, end: u64, label: &str| {
            if start < end {
                let first = start + 1;
                parts.push(if first == end {
                    format!("第 {end} 条{label}")
                } else {
                    format!("第 {first} 至 {end} 条{label}")
                });
            }
        };
        range(0, self.last_acknowledged, "已确认收到");
        range(self.last_acknowledged, self.last_offered, "已提供但未确认");
        range(self.last_offered, self.message_seq, "尚未提供");
        let mut note = format!("追加要求：{}。", parts.join("，"));
        if self.previous_lease {
            note.push_str("提供记录来自之前的任务租约。");
        }
        note
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lifecycle::pending;

    #[test]
    fn empty_poll_after_rotation_preserves_prior_confirmation_without_resending() {
        let mut task = json!({
            "provider":"dot", "lease_generation":1, "message_seq":1,
            "steers":[{"message_seq":1, "op_id":"first"}]
        });
        assert_eq!(pending(&mut task, &json!({}), true).unwrap().len(), 1);
        let ack = json!({"ack_steer_seq":1});
        assert!(pending(&mut task, &ack, false).unwrap().is_empty());
        task["lease_generation"] = json!(2);
        for heartbeat in [true, false] {
            assert!(
                pending(&mut task, &json!({}), heartbeat)
                    .unwrap()
                    .is_empty()
            );
            let detail = SteerDelivery::from_task(&task).unwrap().view();
            assert_eq!(detail["previous_lease"], true);
            assert_eq!(detail["state"], "confirmed");
            assert_eq!(task["steer_lease_generation"], 1);
        }
        task["message_seq"] = json!(2);
        task["steers"]
            .as_array_mut()
            .unwrap()
            .push(json!({"message_seq":2, "op_id":"second"}));
        let next = pending(&mut task, &json!({}), true).unwrap();
        assert_eq!(next.len(), 1);
        assert_eq!(next[0]["op_id"], "second");
        assert_eq!(task["steer_lease_generation"], 2);
        assert!(
            SteerDelivery::compact(&task)
                .get("previous_lease")
                .is_none()
        );
    }

    #[test]
    fn empty_heartbeat_before_rotation_is_not_an_offer_on_the_old_lease() {
        let mut task = json!({
            "provider":"dot", "lease_generation":2, "steer_lease_generation":1,
            "acknowledged_steer_seq":0, "message_seq":1, "steers":[{"message_seq":1}]
        });
        for offered in [Value::Null, json!(0), json!(2), json!("1")] {
            task["delivered_steer_seq"] = offered;
            let compact = SteerDelivery::compact(&task);
            let detail = SteerDelivery::from_task(&task).unwrap().view();
            assert!(compact.get("previous_lease").is_none());
            assert!(detail.get("previous_lease").is_none());
            assert!(!detail["note"].as_str().unwrap().contains("之前"));
            let missing = task["delivered_steer_seq"].is_null() || task["delivered_steer_seq"] == 0;
            let expected = if missing { "not_offered" } else { "unknown" };
            assert_eq!(compact["state"], expected);
            assert_eq!(detail["state"], expected);
        }
    }

    #[test]
    fn only_dot_messages_with_consistent_counters_have_delivery_states() {
        let mut task = json!({"provider":"dot","lease_generation":1,"message_seq":0});
        assert!(SteerDelivery::from_task(&task).is_none());
        task["message_seq"] = json!(3);
        let view = |task: &Value| SteerDelivery::from_task(task).unwrap().view();
        assert_eq!(view(&task)["state"], "unknown");
        task["steers"] = json!([{"message_seq":3}]);
        assert_eq!(view(&task)["state"], "not_offered");
        task["delivered_steer_seq"] = json!(2);
        task["acknowledged_steer_seq"] = json!(1);
        assert_eq!(view(&task)["state"], "unknown");
        task["steer_lease_generation"] = json!(1);
        assert_eq!(
            view(&task)["note"],
            "追加要求：第 1 条已确认收到，第 2 条已提供但未确认，第 3 条尚未提供。"
        );
        task["lease_generation"] = json!(2);
        task["delivered_steer_seq"] = json!(3);
        assert_eq!(view(&task)["previous_lease"], true);
        assert_eq!(SteerDelivery::compact(&task)["previous_lease"], true);
        assert_eq!(view(&task)["state"], "offered_unconfirmed");
        assert_eq!(view(&task)["confirmed"], false);
        task["acknowledged_steer_seq"] = json!(3);
        assert_eq!(view(&task)["state"], "confirmed");
        task["delivered_steer_seq"] = json!(1);
        assert_eq!(view(&task)["state"], "unknown");
        assert_eq!(view(&task)["confirmed"], false);
        task["provider"] = json!("gemini_web");
        assert!(SteerDelivery::from_task(&task).is_none());
    }
}
