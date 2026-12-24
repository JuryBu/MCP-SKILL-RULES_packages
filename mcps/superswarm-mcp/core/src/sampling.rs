pub(crate) mod calibration;
pub(crate) mod control;
mod decision;
mod dot;
mod records;
mod retry;
pub(crate) mod rotation;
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

fn gemini_default(config: &Value) -> &str {
    config["gemini_defaults"]["model"]
        .as_str()
        .unwrap_or("carbon")
}

pub(crate) fn is_sample(task: &Value) -> bool {
    task["purpose"] == "speed_sample"
}

const DOT_LOAD: &str = "speed:dot-load";
pub(crate) const CLOSE_WAIT_MS: u64 = 15 * 60_000;
const REPORT_CLOCK_TOLERANCE_MS: u64 = 5_000;

pub(crate) fn business_count(tx: &Tx<'_>, slot: &str) -> Result<u64> {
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

pub(crate) fn estimate_v2(provider: &str, cjk: u64, ascii: u64, other: u64) -> u64 {
    let cjk_weight = match provider {
        "dot" => 18,
        "gemini_web" => 16,
        _ => return 0,
    };
    let weighted = cjk_weight * u128::from(cjk) + 5 * u128::from(ascii) + 10 * u128::from(other);
    weighted.div_ceil(20).min(u128::from(u64::MAX)) as u64
}

pub(crate) fn instructions(task: &Value) -> String {
    dot::prompt_for_task(task)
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
    dot::observe_runtime(task, args, name == "complete_task");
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
    if pending["mode"] == "chat" {
        return tx.del("speed:pending");
    }
    let mut record = metrics.clone();
    record["provider"] = json!("gemini_web");
    record["model"] = pending["requested_model"].clone();
    record["mode"] = pending["mode"].clone();
    record["requested_effort"] = pending["requested_effort"].clone();
    record["observed_effort"] = metrics["observed_effort"].clone();
    record["max_duration_sec"] = pending["max_duration_sec"].clone();
    if let Some(version) = pending["tokenizer_version"].as_str() {
        record["tokenizer_version"] = json!(version);
    }
    if let Some(count) = pending["concurrent_tasks"].as_u64() {
        let end = business_count(tx, text(pending, "slot_id")?)?;
        record["end_concurrent_tasks"] = json!(end);
        if end != count || pending["load_changed"] == true {
            record["load_changed"] = json!(true);
        }
    } else {
        record["load_unknown"] = json!(true);
    }
    record["target_tokens"] = pending["target_tokens"].clone();
    record["sample_quality"] = metrics["sample_quality"].clone();
    if record["outcome"] == "completed" {
        if pending["requested_model"]
            .as_str()
            .zip(metrics["observed_model"].as_str())
            .is_some_and(|(expected, actual)| !gemini_models_match(expected, actual))
        {
            record["sample_quality"] = json!("model_mismatch");
        } else if pending["requested_effort"]
            .as_str()
            .zip(metrics["observed_effort"].as_str())
            .is_some_and(|(expected, actual)| expected != actual)
        {
            record["sample_quality"] = json!("runtime_mismatch");
        }
    }
    if record["sample_quality"] == "ok" {
        if record["page_closed_confirmed"] == false {
            record["sample_quality"] = json!("page_close_unconfirmed");
        } else if (matches!(record["prompt_version"].as_u64(), Some(2 | 3))
            || record["dispatch_stage"].is_string())
            && !decision::verified_capture(&record)
        {
            record["sample_quality"] = json!("capture_unverified");
        }
    }
    if (record["sample_quality"] == "ok"
        || (record["sample_quality"] == "short_output" && record["short_turn_verified"] == true))
        && record["tokenizer_version"] == "tok_est_v2"
        && let Some(started) = pending["dispatched_at"].as_u64()
        && record["t_total_ms"].as_u64().is_some_and(|elapsed| {
            elapsed
                > at.saturating_sub(started)
                    .saturating_add(REPORT_CLOCK_TOLERANCE_MS)
        })
    {
        record["sample_quality"] = json!("timing_inconsistent");
    }
    decision::conclude(tx, pending, &mut record, at)?;
    records::insert(tx, pending, record, at)?;
    tx.del("speed:pending")
}

pub(crate) fn pending_expired(pending: &Value, at: u64) -> bool {
    let deadline = pending["expires_at"].as_u64().unwrap_or_default();
    if pending["awaiting_close"] != true {
        return at >= deadline;
    }
    let since = pending["close_pending_at"]
        .as_u64()
        .or_else(|| pending["dispatched_at"].as_u64())
        .unwrap_or_default();
    at >= deadline.min(since.saturating_add(CLOSE_WAIT_MS))
}

pub(crate) fn expire(tx: &mut Tx<'_>, at: u64) -> Result<()> {
    if let Some(mut pending) = tx.get("speed:pending")?
        && pending_expired(&pending, at)
    {
        if pending["awaiting_close"] == true {
            return tx.del("speed:pending");
        }
        let keep_page = pending["dispatched_at"].is_u64()
            && crate::runner::owner_may_hold_sample_page(tx, &pending, at)?;
        if pending["timed_out"] == true {
            let expired = pending["expires_at"].as_u64().unwrap_or_default();
            if !keep_page || at >= expired.saturating_add(CLOSE_WAIT_MS) {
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
                "skip_or_error_reason": if pending["report_budget_ms"].is_u64()
                    && !pending["dispatched_at"].is_u64() {
                    "dispatch_expired"
                } else {
                    "probe_expired"
                }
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
        || crate::lifecycle::doorbell::avoid_until(&account) > at
        || account["hard_cap"].as_u64() == Some(0)
        || account["models"].as_array().is_some_and(|models| {
            !models.iter().any(|item| {
                item.as_str()
                    .zip(task["model"].as_str())
                    .is_some_and(|(name, model)| name.trim().eq_ignore_ascii_case(model))
            })
        })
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
    let hard = account["hard_cap"].as_u64().unwrap_or(1);
    let effective_hard = if crate::lifecycle::doorbell::recommended(&account, at) {
        hard.min(1)
    } else {
        hard
    };
    Ok(held < effective_hard)
}

fn unavailable_leg(task: &Value) -> Option<&str> {
    let measurement = &task["measurement"];
    let quality = measurement["quality_flag"]
        .as_str()
        .unwrap_or("missing_sample");
    if quality != "ok" {
        return Some(quality);
    }
    let role = task["sample_role"].as_str()?;
    if !measurement[role]["elapsed_ms"]
        .as_u64()
        .is_some_and(|elapsed| elapsed > 0)
    {
        return Some("missing_clock");
    }
    None
}

pub(crate) fn finish_dot(tx: &mut Tx<'_>, task: &Value) -> Result<()> {
    let at = task["completed_at"].as_u64().unwrap_or_else(now);
    let group = text(task, "sample_group_id")?;
    let long_pair = task["sample_kind"] == "dot_result_long";
    let first_key = format!("speed:first:{group}");
    let is_first = long_pair && task["sample_index"] == 0;
    let legacy = task["sample_prompt_version"].as_u64().unwrap_or(1) < 3;
    let mut record = json!({
        "provider":"dot", "model":task["model"], "effort":task["effort"],
        "requested_effort":task["effort"],
        "model_reported":task["sample_model_reported"]==true,
        "verified_effort": task["sample_verified_effort"],
        "runtime_verified": task["sample_runtime_verified"] == true,
        "runtime_mismatch":task["sample_runtime_mismatch"] == true,
        "runtime_evidence": task["sample_runtime_evidence"],
        "prompt_version": task["sample_prompt_version"],
        "outcome":phase(task), "sample_order":task["sample_order"],
        "target_tokens": task["target_tokens"],
        "application_timing":task["application_timing"],
        "timing_source":"http_application_body", "ttft_ms":null,
        "ttft_reason":"not_observable", "measurement":task["measurement"],
        "sample_quality":task["measurement"]["quality_flag"]
    });
    if !legacy {
        record["tokenizer_version"] = task["tokenizer_version"].clone();
        if !long_pair {
            record["target_bytes"] = task["target_bytes"].clone();
        }
    }
    let mut fault = task["sample_fault"].clone();
    let mut source = task.clone();
    if let Some(load) = tx.get(DOT_LOAD)?
        && load["sample_id"] == task["sample_id"]
    {
        let end = business_count(tx, text(task, "slot_id")?)?;
        record["end_concurrent_tasks"] = json!(end);
        if load["changed"] == true || task["concurrent_tasks"] != end {
            source["load_changed"] = json!(true);
        }
        source["concurrent_tasks"] = load["peak"].clone();
        tx.del(DOT_LOAD)?;
    } else {
        record["load_unknown"] = json!(true);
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
        let next = tx.get(&next_key)?;
        tx.del(&next_key)?;
        if fault.is_null() && legacy && record["model_reported"] != true {
            fault = json!("model_unverified");
        }
        if fault.is_null() && record["prompt_version"] == 2 && record["runtime_verified"] != true {
            fault = json!("runtime_unverified");
        }
        if !legacy
            && fault.is_null()
            && let Some(reason) = unavailable_leg(task)
        {
            fault = json!(reason);
        }
        if fault.is_null()
            && let Some(mut next) = next
            && can_continue(tx, task, at)?
        {
            tx.put(
                &first_key,
                &json!({"measurement":task["measurement"],"sample_id":task["sample_id"],
                "model_reported":record["model_reported"],
                "runtime_verified":record["runtime_verified"],
                "runtime_evidence":record["runtime_evidence"],
                "verified_effort":record["verified_effort"]}),
            )?;
            next["created_at"] = json!(at);
            next["first_concurrent_tasks"] = source["concurrent_tasks"].clone();
            next["first_load_unknown"] = json!(record["load_unknown"] == true);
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
            record["first_runtime_evidence"] = first["runtime_evidence"].clone();
            if first["runtime_verified"] != true {
                record["runtime_verified"] = json!(false);
            }
            if first["verified_effort"] != record["verified_effort"] {
                if first["verified_effort"].is_string() && record["verified_effort"].is_string() {
                    record["runtime_mismatch"] = json!(true);
                    record["conflict_fields"] = json!(["effort"]);
                    if fault.is_null() {
                        fault = json!("runtime_mismatch");
                    }
                }
                record["verified_effort"] = Value::Null;
                record["runtime_verified"] = json!(false);
            }
            if first["model_reported"] != true {
                record["model_reported"] = json!(false);
            }
            dot::pair(&first["measurement"], &task["measurement"])
        } else {
            dot::pair(&task["measurement"], &Value::Null)
        };
        for key in [
            "marginal_tps",
            "marginal_cps",
            "delta_ms",
            "delta_tokens",
            "delta_chars",
            "short",
            "long",
            "quality_evidence",
        ] {
            record[key] = pair[key].clone();
        }
        record["sample_quality"] = pair["quality_flag"].clone();
    }
    if long_pair
        && !is_first
        && (!source["first_concurrent_tasks"].is_u64() || source["first_load_unknown"] == true)
    {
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
    if legacy
        && fault.is_null()
        && record["pair_pending"] != true
        && record["model_reported"] != true
        && record["sample_quality"] == "ok"
    {
        fault = json!("model_unverified");
    }
    if fault.is_null()
        && record["pair_pending"] != true
        && record["prompt_version"] == 2
        && record["runtime_verified"] != true
        && record["sample_quality"] == "ok"
    {
        fault = json!("runtime_unverified");
    }
    if let Some(flag) = fault.as_str() {
        if flag == "runtime_mismatch" {
            record["runtime_mismatch"] = json!(true);
        }
        record["sample_quality"] = json!(flag);
        record["marginal_tps"] = Value::Null;
        record["marginal_cps"] = Value::Null;
    }
    record["quality_flag"] = record["sample_quality"].clone();
    decision::conclude(tx, &source, &mut record, at)?;
    records::insert(tx, &source, record, at)
}
