use crate::lifecycle::{GeminiParallelism, verified_value, visible_verification};
use crate::{Tx, phase, sha, token};
use anyhow::Result;
use serde_json::{Map, Value, json};

const SALT_KEY: &str = "notice-meta:usage-salt";

pub(super) fn artifacts(task: &Value) -> (usize, Option<u64>) {
    let Some(entries) = task["manifest"].as_array() else {
        return (0, None);
    };
    let bytes = entries.iter().try_fold(0_u64, |total, entry| {
        total.checked_add(entry["total_bytes"].as_u64()?)
    });
    (entries.len(), bytes)
}

fn digest(salt: &str, provider: &str, slot: &str) -> String {
    sha(format!("superswarm-usage-v1:{salt}:{provider}:{slot}"))
}

pub(crate) fn slot_digest(tx: &Tx<'_>, provider: &str, slot: &str) -> Result<Option<String>> {
    let Some(salt) = tx.get(SALT_KEY)? else {
        return Ok(None);
    };
    Ok(salt
        .as_str()
        .filter(|salt| !salt.is_empty())
        .map(|salt| digest(salt, provider, slot)))
}

pub(crate) fn account_aliases(
    tx: &Tx<'_>,
    accounts: &[Value],
) -> Result<std::collections::HashMap<String, String>> {
    let salt = tx.get(SALT_KEY)?;
    let mut aliases = std::collections::HashMap::new();
    if let Some(salt) = salt.as_ref().and_then(Value::as_str) {
        for account in accounts {
            if let (Some(provider), Some(slot)) = (
                account["provider"].as_str(),
                account["principal_id"].as_str(),
            ) {
                aliases.insert(digest(salt, provider, slot), sha(slot)[..8].to_owned());
            }
        }
    }
    Ok(aliases)
}

fn slot_alias(tx: &mut Tx<'_>, task: &Value, provider: &str) -> Result<Option<String>> {
    let Some(slot) = task["slot_id"].as_str().filter(|slot| !slot.is_empty()) else {
        return Ok(None);
    };
    let salt = match tx.get(SALT_KEY)? {
        Some(existing) => existing.as_str().unwrap_or_default().to_owned(),
        None => {
            let salt = token();
            tx.put(SALT_KEY, &json!(salt))?;
            salt
        }
    };
    anyhow::ensure!(!salt.is_empty(), "USAGE_SALT_INVALID");
    Ok(Some(digest(&salt, provider, slot)))
}

fn model_label(raw: &Value) -> Option<&str> {
    raw.as_str().filter(|label| {
        !label.is_empty()
            && label.len() <= 128
            && label.trim() == *label
            && label.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b' ')
            })
            && !label
                .get(..7)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("Bearer "))
            && !label.starts_with("sk-")
    })
}

fn runtime<'value>(get_field: impl Fn(&str) -> &'value Value) -> Value {
    let mut output = Map::new();
    if let Some(model) = model_label(get_field("model")) {
        output.insert("model".into(), json!(model));
    }
    for (key, allowed) in [
        ("mode", &["chat", "task"][..]),
        (
            "effort",
            &[
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
                "persistent",
                "ultra",
            ][..],
        ),
    ] {
        if let Some(value) = get_field(key)
            .as_str()
            .filter(|value| allowed.contains(value))
        {
            output.insert(key.into(), json!(value));
        }
    }
    if let Some(count) = get_field("subagent_count").as_u64() {
        output.insert("subagent_count".into(), json!(count));
    }
    if output.is_empty() {
        Value::Null
    } else {
        Value::Object(output)
    }
}

fn quota_observation(raw: &Value) -> Value {
    if let Some(value) = raw.as_u64() {
        return json!(value);
    }
    if let Some(remaining) = raw["remaining"].as_u64() {
        return json!({
            "remaining": remaining,
            "limit": raw["limit"].as_u64(),
            "observed_at": raw["observed_at"].as_u64(),
            "reset_at": raw["reset_at"].as_u64()
        });
    }
    json!("unknown")
}

pub(super) fn record(
    tx: &mut Tx<'_>,
    task: &Value,
    task_id: &str,
    revision: u64,
    event_id: &str,
    artifact_count: usize,
    artifact_total_bytes: Option<u64>,
) -> Result<Value> {
    let provider = match task["provider"].as_str() {
        Some("dot") => "dot",
        Some("gemini_web") => "gemini_web",
        _ => "unknown",
    };
    let slot = slot_alias(tx, task, provider)?;
    let created = task["created_at"].as_u64();
    let claimed = task["claimed_at"].as_u64();
    let completed = task["completed_at"].as_u64();
    let claimed_duration = completed
        .zip(claimed)
        .and_then(|(end, start)| end.checked_sub(start));
    let bytes_in = task["gateway_visible_bytes_in"].as_u64();
    let bytes_out = task["gateway_visible_bytes_out"].as_u64();
    let floor = task["gateway_visible_tokens_floor"].as_u64();
    let estimate = bytes_in
        .zip(bytes_out)
        .and_then(|(input, output)| input.checked_add(output))
        .map(|bytes| bytes.div_ceil(4).max(floor.unwrap_or(0)));
    let parallelism = GeminiParallelism::from_record(task);
    let requested = runtime(|field| {
        if field == "subagent_count" && matches!(parallelism, Some(GeminiParallelism::Auto)) {
            return &Value::Null;
        }
        task["requested_runtime"]
            .get(field)
            .or_else(|| task.get(field))
            .unwrap_or(&Value::Null)
    });
    let verified = runtime(|field| verified_value(task, field));
    let mut record = json!({
        "event_id": event_id,
        "task_id": task_id,
        "revision": revision,
        "status": phase(task),
        "provider": provider,
        "slot_id": slot,
        "requested_runtime": requested,
        "verified_runtime": verified,
        "created_at": created,
        "claimed_at": claimed,
        "completed_at": completed,
        "wall_duration_ms": completed.zip(created).and_then(|(end, start)| end.checked_sub(start)),
        "claimed_duration_ms": claimed_duration,
        "active_agent_seconds": claimed_duration.map(|duration| duration as f64 / 1000.0),
        "gateway_visible_bytes_in": bytes_in,
        "gateway_visible_bytes_out": bytes_out,
        "gateway_visible_tokens_floor": floor,
        "usage_basis": {
            "active_agent_seconds": {
                "method": "claimed_to_terminal_wall_seconds",
                "description": "单个已领任务从领取到终态经过的秒数，包含等待，不乘以并发数，不是 GPU 时间或平台实测运行用量。"
            },
            "gateway_visible_tokens_floor": {
                "method": "one_per_nonempty_gateway_frame",
                "description": "模型工作接口记入任务的每个非空请求和业务响应各计一个词元，不含执行器在网页输入的内容，不是平台实测词元或账单。"
            }
        },
        "artifact_count": artifact_count,
        "artifact_total_bytes": artifact_total_bytes,
        "retry_count": task["retry_count"].as_u64(),
        "cooldown_until": task["cooldown_until"].as_u64(),
        "estimated_cloud_tokens": {
            "method": "estimated_v1",
            "value": estimate,
            "basis": "按网关可见输入和输出每四字节估算一词元，若有已知词元下界则不低于该值；请求封装与重复传输可能抬高估值，不包含不可见推理和工具消耗"
        },
        "provider_quota_observation": quota_observation(&task["provider_quota_observation"])
    });
    if let Some(policy) = parallelism {
        record["gemini_parallelism"] = policy.as_json();
        record["subagent_limit_exceeded"] =
            json!(policy.limit_exceeded(record["verified_runtime"]["subagent_count"].as_u64()));
    }
    let verification = visible_verification(task, &record["verified_runtime"]);
    if let Some(object) = record.as_object_mut() {
        object.extend(verification);
    }
    Ok(record)
}

#[cfg(test)]
mod observed_tests;
