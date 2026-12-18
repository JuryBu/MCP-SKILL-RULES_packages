pub(crate) mod calibration;
pub(crate) mod control;
mod dot;
mod records;
pub(crate) mod timing;

use crate::{Tx, active, gemini, now, phase, text};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

pub(crate) use crate::notice::flush_samples as flush;
pub(crate) use records::samples;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod wire_tests;

pub(crate) fn is_sample(task: &Value) -> bool {
    task["purpose"] == "speed_sample"
}

const DOT_LOAD: &str = "speed:dot-load";

fn business_count(tx: &Tx<'_>, slot: &str) -> Result<u64> {
    Ok(tx
        .active_tasks()?
        .iter()
        .filter(|item| {
            item["slot_id"] == slot && !is_sample(item) && phase(item) == "claimed_by_model"
        })
        .count() as u64)
}

pub(crate) fn record_dot_claim(tx: &mut Tx<'_>, task: &mut Value) -> Result<()> {
    if is_sample(task) {
        let slot = text(task, "slot_id")?;
        let count = business_count(tx, slot)?;
        tx.put(
            DOT_LOAD,
            &json!({
                "sample_id":task["sample_id"], "slot_id":slot, "peak":count
            }),
        )?;
        task["concurrent_tasks"] = json!(count);
    } else if let Some(mut load) = tx.get(DOT_LOAD)?
        && load["slot_id"] == task["slot_id"]
    {
        let count = business_count(tx, text(task, "slot_id")?)?.saturating_add(1);
        load["peak"] = json!(count.max(load["peak"].as_u64().unwrap_or(0)));
        load["changed"] = json!(true);
        tx.put(DOT_LOAD, &load)?;
    }
    Ok(())
}

pub(crate) fn estimate(cjk: u64, ascii: u64, other: u64) -> u64 {
    let weighted = 14 * u128::from(cjk) + 5 * u128::from(ascii) + 20 * u128::from(other);
    weighted.div_ceil(20).min(u128::from(u64::MAX)) as u64
}

pub(crate) fn instructions(task: &Value) -> String {
    dot::prompt(
        task["sample_kind"].as_str().unwrap_or_default(),
        task["sample_role"].as_str().unwrap_or_default(),
        task["sample_order"].as_str().unwrap_or_default(),
        task["target_tokens"].as_u64().unwrap_or_default(),
    )
}

pub(crate) fn observe(
    task: &mut Value,
    name: &str,
    args: &Value,
    trace: Option<&timing::Exchange>,
) -> Result<()> {
    if name == "heartbeat_task" {
        task["sample_fault"] = json!("unexpected_heartbeat");
        return Ok(());
    }
    let actual = &args["verified_runtime"];
    let requested = &task["requested_runtime"];
    let effort_mismatch = requested["effort"]
        .as_str()
        .is_some_and(|effort| !effort.trim().is_empty())
        && !actual["effort"].is_null()
        && actual["effort"] != requested["effort"];
    if effort_mismatch
        || ["model", "provider", "subagent_count"]
            .iter()
            .any(|key| !actual[*key].is_null() && actual[*key] != requested[*key])
    {
        task["sample_fault"] = json!("runtime_mismatch");
    }
    if actual["model"].is_string() && actual["model"] == task["model"] {
        task["sample_model_reported"] = json!(true);
    }
    let elapsed = trace.and_then(|exchange| exchange.measure(task, name == "report_progress"));
    dot::step(task, name, args, elapsed)
}

pub(crate) fn gemini_models_match(expected: &str, actual: &str) -> bool {
    gemini::historical(expected).is_some_and(|model| gemini::historical(actual) == Some(model))
}

pub(crate) fn finish_gemini(
    tx: &mut Tx<'_>,
    pending: &Value,
    metrics: &Value,
    at: u64,
) -> Result<()> {
    ensure!(
        is_sample(pending) && pending["sample_id"] == pending["probe_id"],
        "SAMPLE_INVALID"
    );
    let mut record = metrics.clone();
    record["provider"] = json!("gemini_web");
    record["model"] = pending["requested_model"].clone();
    record["mode"] = pending["mode"].clone();
    record["requested_effort"] = pending["requested_effort"].clone();
    record["observed_effort"] = if record["outcome"] == "completed" {
        metrics["observed_effort"].clone()
    } else {
        Value::Null
    };
    record["target_tokens"] = pending["target_tokens"].clone();
    record["sample_quality"] = metrics["sample_quality"].clone();
    if record["outcome"] == "completed"
        && !pending["requested_model"]
            .as_str()
            .zip(metrics["observed_model"].as_str())
            .is_some_and(|(expected, actual)| gemini_models_match(expected, actual))
    {
        record["sample_quality"] = json!("model_mismatch");
    }
    records::insert(tx, pending, record, at)?;
    tx.del("speed:pending")
}

pub(crate) fn expire(tx: &mut Tx<'_>, at: u64) -> Result<()> {
    if let Some(mut pending) = tx.get("speed:pending")?
        && pending["expires_at"].as_u64().unwrap_or_default() <= at
    {
        let keep_page = pending["dispatched_at"].is_u64()
            && crate::runner::owner_may_hold_sample_page(tx, &pending, at)?;
        if pending["timed_out"] == true {
            if !keep_page {
                tx.del("speed:pending")?;
            }
            return Ok(());
        }
        for (key, value) in tx.scan("speed:late:")? {
            if value["expires_at"]
                .as_u64()
                .unwrap_or_default()
                .saturating_add(300_000)
                <= at
            {
                tx.del(&key)?;
            }
        }
        finish_gemini(
            tx,
            &pending,
            &json!({
                "outcome":"timeout", "sample_quality":"failed",
                "skip_or_error_reason":"probe_expired"
            }),
            at,
        )?;
        if pending["dispatched_at"].is_u64() {
            pending["timed_out"] = json!(true);
            tx.put(
                &format!("speed:late:{}", text(&pending, "probe_id")?),
                &pending,
            )?;
            if keep_page {
                tx.put("speed:pending", &pending)?;
            }
        }
    }
    Ok(())
}

fn can_continue(tx: &Tx<'_>, task: &Value, at: u64) -> Result<bool> {
    let slot = text(task, "slot_id")?;
    let Some(account) = tx.get(&format!("acct:{slot}"))? else {
        return Ok(false);
    };
    if account["provider"] != "dot"
        || account["enabled"] != true
        || account["queue"] != task["queue"]
        || account["cooldown_until"].as_u64().unwrap_or(0) > at
        || account["hard_cap"].as_u64() == Some(0)
        || account["models"]
            .as_array()
            .is_some_and(|models| !models.is_empty() && !models.contains(&task["model"]))
        || account["scopes"]
            .as_array()
            .is_some_and(|scopes| !scopes.iter().any(|scope| scope == "work"))
    {
        return Ok(false);
    }
    let held = tx
        .active_tasks()?
        .iter()
        .filter(|other| other["slot_id"] == slot && active(other))
        .map(|other| other["subagent_count"].as_u64().unwrap_or(1).max(1))
        .fold(0_u64, u64::saturating_add);
    Ok(held < account["hard_cap"].as_u64().unwrap_or(1))
}

pub(crate) fn finish_dot(tx: &mut Tx<'_>, task: &Value) -> Result<()> {
    let at = task["completed_at"].as_u64().unwrap_or_else(now);
    let group = text(task, "sample_group_id")?;
    let long_pair = task["sample_kind"] == "dot_result_long";
    let first_key = format!("speed:first:{group}");
    let is_first = long_pair && task["sample_index"] == 0;
    let mut record = json!({
        "provider":"dot", "model":task["model"], "effort":task["effort"],
        "model_reported":task["sample_model_reported"]==true,
        "outcome":phase(task), "sample_order":task["sample_order"],
        "target_tokens": task["target_tokens"],
        "application_timing":task["application_timing"],
        "timing_source":"http_application_body", "ttft_ms":null,
        "ttft_reason":"not_observable", "measurement":task["measurement"],
        "sample_quality":task["measurement"]["quality_flag"]
    });
    let mut fault = task["sample_fault"].clone();
    let mut source = task.clone();
    if let Some(load) = tx.get(DOT_LOAD)?
        && load["sample_id"] == task["sample_id"]
    {
        if load["changed"] == true
            || task["concurrent_tasks"] != business_count(tx, text(task, "slot_id")?)?
        {
            source["load_changed"] = json!(true);
        }
        source["concurrent_tasks"] = load["peak"].clone();
        tx.del(DOT_LOAD)?;
    }
    if phase(task) != "completed" {
        fault = json!(if task["error"]["code"] == "RATE_LIMITED" {
            "rate_limited"
        } else {
            phase(task)
        });
    }
    if is_first {
        let next_key = format!("speed:next:{group}");
        let mut next = tx.require(&next_key)?;
        tx.del(&next_key)?;
        if fault.is_null() && can_continue(tx, task, at)? {
            tx.put(
                &first_key,
                &json!({"measurement":task["measurement"],"sample_id":task["sample_id"],
                "model_reported":record["model_reported"]}),
            )?;
            next["created_at"] = json!(at);
            next["first_concurrent_tasks"] = source["concurrent_tasks"].clone();
            next["load_changed"] = source["load_changed"].clone();
            next["concurrent_tasks"] = json!(business_count(tx, text(&next, "slot_id")?)?);
            tx.save_task(&next)?;
            record["pair_pending"] = json!(true);
        } else if fault.is_null() {
            fault = json!("slot_changed");
        }
    } else {
        let pair = if long_pair {
            let first = tx.get(&first_key)?.unwrap_or(Value::Null);
            tx.del(&first_key)?;
            record["paired_sample_id"] = first["sample_id"].clone();
            if first["model_reported"] != true {
                record["model_reported"] = json!(false);
            }
            dot::pair(&first["measurement"], &task["measurement"])
        } else {
            dot::pair(&task["measurement"], &Value::Null)
        };
        for key in [
            "marginal_tps",
            "delta_ms",
            "delta_tokens",
            "short",
            "long",
            "quality_evidence",
        ] {
            record[key] = pair[key].clone();
        }
        record["sample_quality"] = pair["quality_flag"].clone();
    }
    if long_pair && !is_first && !source["first_concurrent_tasks"].is_u64() {
        record["load_unknown"] = json!(true);
    }
    if source["load_changed"] == true
        || (long_pair
            && !is_first
            && source["first_concurrent_tasks"].is_u64()
            && source["first_concurrent_tasks"] != source["concurrent_tasks"])
    {
        record["load_changed"] = json!(true);
    }
    if fault.is_null()
        && record["pair_pending"] != true
        && record["model_reported"] != true
        && record["sample_quality"] == "ok"
    {
        fault = json!("model_unverified");
    }
    if let Some(flag) = fault.as_str() {
        record["sample_quality"] = json!(flag);
        record["marginal_tps"] = Value::Null;
    }
    record["quality_flag"] = record["sample_quality"].clone();
    records::insert(tx, &source, record, at)
}
