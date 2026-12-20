use crate::gemini;
use crate::ledger::usage::{HistoryWindow, PREFIX as USAGE_PREFIX, history_page};
use crate::lifecycle::{StopReason, verified_value, visible_verification};
use crate::local::pool::DOT_EFFORTS;
use crate::{Tx, sha};
use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, Datelike, Days, Local, Months, NaiveDate, NaiveTime, TimeZone};
use serde_json::{Value, json};
use std::collections::BTreeSet;

const PAGE_SIZE: usize = 20;
const DOT_MODELS: &[&str] = &[
    "GPT-6.3 Astra",
    "GPT-6.3 Sol",
    "gpt-6.3-astra",
    "gpt-6.3-sol",
    "gpt-5.5-luna",
    "gpt-5.6-luna",
    "gpt-6-luna",
    "gpt-6-sol",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
];

fn calendar_window(period: &str, stamp: u64) -> Result<HistoryWindow> {
    if period == "all" {
        return Ok(HistoryWindow::All);
    }
    let day = i64::try_from(stamp)
        .ok()
        .and_then(DateTime::from_timestamp_millis)
        .context("INVALID_ARGUMENT 当前时间无效")?
        .with_timezone(&Local)
        .date_naive();
    let (start, end) = match period {
        "day" => (day, day.succ_opt()),
        "week" => {
            let start = day
                .checked_sub_days(Days::new(u64::from(day.weekday().num_days_from_monday())))
                .context("INVALID_ARGUMENT 周起始时间无效")?;
            (start, start.checked_add_days(Days::new(7)))
        }
        "month" => {
            let start = day.with_day(1).context("INVALID_ARGUMENT 月起始时间无效")?;
            (start, start.checked_add_months(Months::new(1)))
        }
        _ => bail!("INVALID_ARGUMENT 战绩时间范围不支持"),
    };
    let end = end.context("INVALID_ARGUMENT 战绩结束时间无效")?;
    let midnight = |date: NaiveDate| {
        Local
            .from_local_datetime(&date.and_time(NaiveTime::MIN))
            .single()
            .map(|time| time.timestamp_millis().max(0) as u64)
    };
    Ok(match midnight(start).zip(midnight(end)) {
        Some((from, until)) => HistoryWindow::Epoch(from..until),
        None => HistoryWindow::LocalDates(start..end),
    })
}

fn safe_model<'catalog>(
    provider: &str,
    raw: &'catalog Value,
    catalog: &'catalog BTreeSet<String>,
) -> Option<&'catalog str> {
    let label = raw.as_str()?;
    if provider == "gemini_web" {
        return gemini::historical(label).map(|_| label);
    }
    if provider != "dot" {
        return None;
    }
    let lower = label.to_ascii_lowercase();
    if lower.starts_with("sk-")
        || lower.starts_with("bearer ")
        || label.trim() != label
        || label.contains("..")
    {
        return None;
    }
    if let Some(known) = catalog.iter().find(|id| id.eq_ignore_ascii_case(label)) {
        return Some(known);
    }
    DOT_MODELS
        .iter()
        .copied()
        .find(|known| known.eq_ignore_ascii_case(label))
}

fn safe_effort(provider: &str, mode: Option<&str>, raw: &Value) -> Option<&'static str> {
    let label = raw.as_str()?;
    let allowed = match provider {
        "gemini_web" if mode == Some("chat") => &gemini::EFFORTS[..],
        "gemini_web" => return None,
        _ => &DOT_EFFORTS[..],
    };
    allowed.iter().copied().find(|known| *known == label)
}

fn safe_quota(raw: &Value) -> Value {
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
    Value::Null
}

fn reason(status: &str, task: &Value) -> &'static str {
    if crate::phase(task) == status {
        match StopReason::from_task(task) {
            Some(StopReason::Unclaimed) => return "等待领取超时",
            Some(StopReason::Refused) => return "执行方拒绝任务",
            Some(StopReason::PolicyRefusal) => return "网页两次确认拒答",
            Some(StopReason::Blocked) => return "执行方遇到阻塞",
            Some(StopReason::LeaseExpired) => return "领取后超时",
            Some(reason @ StopReason::LeaseExpiredWithArtifacts) => return reason.description().1,
            None => {}
        }
        if status == "failed" {
            let raw = &task["error"];
            let code = &raw["code"];
            if code == "MODEL_UNAVAILABLE" && task["model"].as_str().is_some_and(gemini::retired) {
                return "Hydrogen 已下线";
            }
            if raw == 429
                || code == 429
                || matches!(
                    code.as_str().or_else(|| raw.as_str()),
                    Some("429" | "RATE_LIMITED" | "QUOTA_EXHAUSTED")
                )
            {
                return "账号限额";
            }
        }
    }
    match status {
        "completed" => "正常完成",
        "cancelled" => "任务已取消",
        "expired" => "任务超时",
        _ => "执行失败",
    }
}

fn row(
    tx: &Tx<'_>,
    key: &str,
    aliases: &std::collections::HashMap<String, String>,
    catalog: &BTreeSet<String>,
) -> Result<Value> {
    let record = tx.require(key).context("读取本页战绩记录失败")?;
    let task_id = key.strip_prefix(USAGE_PREFIX).context("战绩记录标识无效")?;
    let provider = match record["provider"].as_str() {
        Some("dot") => "dot",
        Some("gemini_web") => "gemini_web",
        _ => "unknown",
    };
    let status = match record["status"].as_str() {
        Some("completed") => "completed",
        Some("cancelled") => "cancelled",
        Some("expired") => "expired",
        _ => "failed",
    };
    let task = if matches!(status, "failed" | "expired") {
        tx.get(&format!("task:{task_id}"))
            .context("读取本页任务状态失败")?
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let requested = &record["requested_runtime"];
    let parallelism = crate::lifecycle::GeminiParallelism::from_record(&record);
    let requested_count = match parallelism {
        Some(policy) => policy.suggested(),
        None => requested["subagent_count"].as_u64(),
    };
    let verified_count = verified_value(&record, "subagent_count").as_u64();
    let requested_mode = requested["mode"]
        .as_str()
        .filter(|mode| matches!(*mode, "task" | "chat"));
    let mode = verified_value(&record, "mode")
        .as_str()
        .filter(|mode| matches!(*mode, "task" | "chat"));
    let mut row = json!({
        "id": &sha(task_id)[..10],
        "account": record["slot_id"].as_str().and_then(|slot| aliases.get(slot)),
        "provider": provider,
        "status": status,
        "created_at": record["created_at"].as_u64(),
        "claimed_at": record["claimed_at"].as_u64(),
        "cooldown_until": record["cooldown_until"].as_u64(),
        "requested_count": requested_count,
        "requested_mode": requested_mode,
        "completed_at": record["completed_at"].as_u64(),
        "duration_ms": record["wall_duration_ms"].as_u64(),
        "claimed_ms": record["claimed_duration_ms"].as_u64(),
        "active_seconds": record["active_agent_seconds"].as_f64(),
        "retries": record["retry_count"].as_u64(),
        "artifact_bytes": record["artifact_total_bytes"].as_u64(),
        "mode": mode,
        "model": safe_model(provider, verified_value(&record, "model"), catalog),
        "effort": safe_effort(provider, mode, verified_value(&record, "effort")),
        "requested_model": safe_model(provider, &requested["model"], catalog),
        "requested_effort": safe_effort(provider, requested_mode, &requested["effort"]),
        "subagent_count": verified_count,
        "artifacts": record["artifact_count"].as_u64(),
        "reported_partial": task["partial_artifacts"].as_array().map_or(0, Vec::len),
        "estimated_tokens": record["estimated_cloud_tokens"]["value"].as_u64(),
        "estimate_method": record["estimated_cloud_tokens"]["method"].as_str().filter(|method| *method == "estimated_v1"),
        "bytes_in": record["gateway_visible_bytes_in"].as_u64(),
        "bytes_out": record["gateway_visible_bytes_out"].as_u64(),
        "token_floor": record["gateway_visible_tokens_floor"].as_u64(),
        "quota": safe_quota(&record["provider_quota_observation"]),
        "reason": reason(status, &task),
    });
    if let Some(policy) = parallelism {
        row["gemini_parallelism"] = policy.as_json();
        row["subagent_limit_exceeded"] = json!(policy.limit_exceeded(verified_count));
    }
    let verification = visible_verification(&record, &row);
    if let Some(object) = row.as_object_mut() {
        object.extend(verification);
    }
    Ok(row)
}

pub(super) fn report(
    tx: &Tx<'_>,
    period: &str,
    page: usize,
    provider: &str,
    stamp: u64,
    aliases: &std::collections::HashMap<String, String>,
    catalog: &BTreeSet<String>,
) -> Result<Value> {
    ensure!(
        matches!(provider, "all" | "dot" | "gemini_web"),
        "INVALID_ARGUMENT 战绩服务商不支持"
    );
    let offset = page.saturating_mul(PAGE_SIZE);
    let result = history_page(
        tx,
        provider,
        calendar_window(period, stamp)?,
        offset,
        PAGE_SIZE,
    )?;
    let totals = result.totals;
    let rows = result
        .keys
        .into_iter()
        .map(|key| row(tx, &key, aliases, catalog))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({
        "total": totals.records,
        "page": page,
        "pages": totals.records.div_ceil(PAGE_SIZE as u64),
        "completed": totals.completed,
        "failed": totals.failed,
        "artifacts": totals.artifacts.value(),
        "estimated_tokens": totals.estimated_tokens.value(),
        "measured_tasks": totals.estimated_tokens.count,
        "active_seconds": totals.active_seconds(),
        "timed_tasks": totals.timed_tasks(),
        "bytes_in": totals.bytes_in.value(),
        "bytes_out": totals.bytes_out.value(),
        "token_floor": totals.token_floor.value(),
        "gemini_models": result.models.into_iter().map(|(model, totals)| json!({
            "model": (!model.is_empty()).then_some(model),
            "total": totals.records,
            "completed": totals.completed,
            "failed": totals.failed,
            "estimated_tokens": totals.estimated_tokens.value(),
            "measured_tasks": totals.estimated_tokens.count,
            "active_seconds": totals.active_seconds(),
            "timed_tasks": totals.timed_tasks(),
        })).collect::<Vec<_>>(),
        "rows": rows,
    }))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod observed_tests;

#[cfg(test)]
#[test]
fn gemini_history_does_not_turn_the_auto_placeholder_or_hint_into_usage() -> Result<()> {
    let (_directory, app) = crate::test_app()?;
    for (id, policy, requested, actual, suggested, exceeded) in [
        (
            "auto_history",
            json!({"kind": "auto", "max": 10}),
            1,
            None,
            None,
            None,
        ),
        (
            "hint_history",
            json!({"kind": "hint", "max": 8}),
            8,
            Some(3),
            Some(8),
            Some(false),
        ),
    ] {
        let mut task = json!({
            "id": id, "provider": "gemini_web", "revision": 1, "internal_phase": "completed",
            "created_at": 1_000, "claimed_at": 2_000, "completed_at": 7_000,
            "gemini_parallelism": policy,
            "requested_runtime": {"model": "4_carbon", "mode": "task", "subagent_count": requested},
        });
        if let Some(actual) = actual {
            task["verified_runtime"] = json!({"subagent_count": actual});
            task["verification_source"] = json!("worker_report");
        }
        app.write(|tx| crate::notice::finish(tx, &task))?;
        let key = format!("usage:{id}");
        app.read(|tx| {
            let usage = tx.require(&key)?;
            let row = row(tx, &key, &Default::default(), &BTreeSet::new())?;
            assert_eq!(usage["gemini_parallelism"], policy);
            assert_eq!(row["gemini_parallelism"], policy);
            assert_eq!(
                usage["requested_runtime"]["subagent_count"].as_u64(),
                suggested
            );
            assert_eq!(row["requested_count"].as_u64(), suggested);
            assert_eq!(usage["verified_runtime"]["subagent_count"].as_u64(), actual);
            assert_eq!(row["subagent_count"].as_u64(), actual);
            assert_eq!(usage["subagent_limit_exceeded"].as_bool(), exceeded);
            assert_eq!(row["subagent_limit_exceeded"].as_bool(), exceeded);
            assert_eq!(usage["active_agent_seconds"].as_f64(), Some(5.0));
            assert_eq!(row["active_seconds"].as_f64(), Some(5.0));
            Ok(())
        })?;
    }
    Ok(())
}
