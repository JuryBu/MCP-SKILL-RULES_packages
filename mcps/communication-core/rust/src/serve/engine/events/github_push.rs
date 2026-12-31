use super::validate_source_topic_filter;
use crate::serve::engine::errors::EngineError;
use crate::serve::store::{
    subscription_intake_exhausted, EventDeliveryPolicy, EventNotifyMode, EventProvider,
    EventRecord, EventSubscription, EventSubscriptionCreate, EventSubscriptionStatus,
    MAX_EVENT_PAYLOAD_BYTES,
};
use serde_json::{json, Value};

const PUSH_HINT: &str = "本地已登记；仓库完工通知接通情况未知。只接收外部推送，不主动拉取或补查。过往匹配可能来自旧规则，试匹配不代表接通。max_triggers=1 首条匹配即停采，不代表多项 CI 全部结束。无推送时请在后台等原作业全部结束，再用 local_event 或 local_file 通知。";

pub(super) fn validate_source(source: &Value) -> Result<Option<String>, EngineError> {
    let valid_part = |part: &str| {
        !matches!(part, "" | "." | "..")
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    };
    if !source
        .get("repo")
        .and_then(Value::as_str)
        .and_then(|repo| repo.split_once('/'))
        .is_some_and(|(owner, name)| valid_part(owner) && valid_part(name))
    {
        return Err(EngineError::invalid_input(
            "GitHub 订阅请用 source.repo 指定 owner/name；不填仓库不能确认要等哪一项。",
        ));
    }
    if source.as_object().is_some_and(|object| {
        object.keys().any(|key| {
            !matches!(
                key.as_str(),
                "repo" | "topic" | "topic_pattern" | "max_triggers"
            )
        })
    }) {
        return Err(EngineError::invalid_input(
            "GitHub 只接收外部推送，不主动拉取。source 仅支持 repo、topic_pattern（或 topic）、max_triggers；不要传凭据或旧轮询参数，请用 match 筛选工作流与终态。"
        ));
    }
    validate_source_topic_filter(source)
}

pub(super) fn check_duplicate(
    request: &EventSubscriptionCreate,
    existing: &EventSubscription,
) -> Result<(), EngineError> {
    let options = &request.options;
    if existing.provider != EventProvider::Github
        || existing.source != request.source
        || existing.targets != request.targets
        || &existing.match_filter != options.match_filter.as_ref().unwrap_or(&json!({}))
        || existing.notify_mode != options.notify_mode.unwrap_or(EventNotifyMode::Instant)
        || options.ttl_ms.is_some_and(|ttl| existing.ttl_ms != ttl)
        || options
            .coalesce_ms
            .is_some_and(|delay| existing.coalesce_ms != delay)
        || options
            .digest_interval_ms
            .is_some_and(|delay| existing.digest_interval_ms != delay)
        || existing.delivery_policy
            != options
                .delivery_policy
                .unwrap_or(EventDeliveryPolicy::NextModelBoundary)
        || (existing.delivery_policy == EventDeliveryPolicy::WhenIdle
            && existing.when_idle_mode.as_deref().unwrap_or("together")
                != options.when_idle_mode.as_deref().unwrap_or("together"))
    {
        return Err(EngineError::new(
            "dedupe_conflict",
            "这个去重键已关联不同的订阅条件、收件人或通知方式。请用 get 核对原订阅；另等一项构建时使用独立的去重键。",
        ));
    }
    Ok(())
}

pub(super) fn annotate(record: &mut Value, sub: &EventSubscription) {
    if sub.provider != EventProvider::Github {
        return;
    }
    let mut status = json!({
        "mode": "push_only",
        "local_registered": true,
        "polling_enabled": false,
        "connection": "unknown",
        "last_match_at_ms": sub.last_event_at,
        "last_error": sub.last_error,
        "consecutive_errors": sub.consecutive_errors,
        "hint": PUSH_HINT
    });
    if subscription_intake_exhausted(sub) {
        status["delivery_hint"] = json!("已达到触发次数上限，不再接收新事件。");
    } else if sub.status != EventSubscriptionStatus::Active {
        status["delivery_hint"] = json!("本地订阅当前未启用，不能等它接收新事件。");
    } else if sub.notify_mode == EventNotifyMode::Silent {
        status["delivery_hint"] = json!("静默订阅只保留匹配记录，不会唤醒对话。");
    }
    if ["events", "state", "per_page", "auth_profile"]
        .iter()
        .any(|key| sub.source.get(key).is_some())
    {
        status["legacy_hint"] = json!("旧参数 events、state、per_page、auth_profile 在此入口不生效，请用 match 筛选推送内容。");
    }
    if sub.source.get("repo").is_none() {
        status["scope_hint"] = json!("旧订阅未限定仓库，沿用原始外层通知匹配；要等指定仓库的构建，请用 source.repo 新建订阅。");
    }
    record["github_push"] = status;
}

pub(super) fn recent_completion<'a>(source: &Value, recent: &'a [EventRecord]) -> Option<&'a str> {
    source.get("repo")?.as_str()?;
    recent.iter().find_map(|event| {
        let body = &event.payload;
        (repo_matches(source, body)
            && body.get("event").is_none_or(|kind| kind == "workflow_run")
            && body["action"] == "completed"
            && body["workflow_run"]["status"] == "completed"
            && body["workflow_run"]["id"].is_u64()
            && body["workflow_run"]["workflow_id"].is_u64()
            && body["workflow_run"]["head_sha"]
                .as_str()
                .is_some_and(|text| !text.is_empty()))
        .then_some(event.created_at.as_str())
    })
}

pub(super) fn repo_matches(source: &Value, payload: &Value) -> bool {
    let Some(repo) = source.get("repo") else {
        return true;
    };
    let Some(expected) = repo.as_str().filter(|name| !name.trim().is_empty()) else {
        return false;
    };
    payload
        .pointer("/repository/full_name")
        .or_else(|| payload.get("repo"))
        .and_then(Value::as_str)
        .is_some_and(|actual| actual.eq_ignore_ascii_case(expected))
}

pub(super) fn decode_relay(payload: &Value) -> Option<Value> {
    let meta = &payload["meta"];
    if let Some(content_type) = meta.get("content_type").filter(|value| !value.is_null()) {
        let media = content_type.as_str()?.split(';').next()?.trim();
        if !media.eq_ignore_ascii_case("application/json")
            && !media.to_ascii_lowercase().ends_with("+json")
        {
            return None;
        }
    }
    let mut body: Value = serde_json::from_str(payload.get("body")?.as_str()?).ok()?;
    let object = body.as_object_mut()?;
    object.remove("event");
    if let Some(kind) = meta["event_type"].as_str().filter(|value| {
        !value.is_empty()
            && value.len() <= 128
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    }) {
        object.insert("event".into(), json!(kind));
    }
    Some(body)
}

pub(super) fn notification_summary(body: &Value) -> String {
    let run = &body["workflow_run"];
    let Some(run_id) = run["id"].as_u64() else {
        return "GitHub 仓库事件，详情请查看事件记录。".into();
    };
    let mut summary = format!("GitHub Actions 运行 #{run_id}");
    for field in ["status", "conclusion"] {
        if let Some(label) = run[field].as_str().filter(|text| {
            !text.is_empty()
                && text.len() <= 48
                && text
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte == b'_')
        }) {
            summary.push_str(" · ");
            summary.push_str(label);
        }
    }
    summary
}

pub(super) fn compact_body(payload: &Value) -> Option<Value> {
    let bytes = serde_json::to_vec(payload).ok()?.len();
    if bytes <= MAX_EVENT_PAYLOAD_BYTES {
        return None;
    }
    let mut clipped = json!({"truncated":true, "original_bytes":bytes});
    for name in ["source", "event", "action", "repo"] {
        if let Some(text) = payload[name]
            .as_str()
            .filter(|text| text.len() <= 256 && !text.chars().any(char::is_control))
        {
            clipped[name] = json!(text);
        }
    }
    if let Some(repo) = payload
        .pointer("/repository/full_name")
        .and_then(Value::as_str)
        .filter(|text| text.len() <= 256)
    {
        clipped["repository"] = json!({"full_name": repo});
    }
    if let Some(run) = payload["workflow_run"].as_object() {
        for name in [
            "id",
            "workflow_id",
            "head_sha",
            "run_attempt",
            "run_number",
            "name",
            "status",
            "conclusion",
        ] {
            if let Some(value) = run.get(name).filter(|value| {
                value.is_u64()
                    || value.is_null()
                    || value.as_str().is_some_and(|text| text.len() <= 256)
            }) {
                clipped["workflow_run"][name] = value.clone();
            }
        }
    }
    if serde_json::to_vec(&clipped).map_or(true, |data| data.len() > MAX_EVENT_PAYLOAD_BYTES) {
        return Some(json!({"truncated":true,"original_bytes":bytes}));
    }
    Some(clipped)
}
