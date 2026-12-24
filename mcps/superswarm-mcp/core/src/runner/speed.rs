use anyhow::{Result, anyhow, ensure};
use axum::{
    body::Bytes,
    extract::{State, rejection::BytesRejection},
    http::{HeaderMap, header},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{App, Tx, gemini, ident, lifecycle, now, phase, sampling};

use super::{
    Credentials, Device, Http, LeaseReport, Policy, Runner, deadline, lease, presence, reply,
};

#[cfg(test)]
mod tests;
mod wire;

use wire::{Mode, PromptProfile, Report, TokenizerVersion};

const PENDING: &str = "speed:pending";
pub(crate) const SAMPLE_RAM_MB: u64 = 4608;
const MIN_SAMPLE_DURATION_SEC: u64 = 60;
pub(crate) const DEFAULT_SAMPLE_DURATION_SEC: u64 = 240;
const LEGACY_MAX_SAMPLE_DURATION_SEC: u64 = 300;
const MAX_SAMPLE_DURATION_SEC: u64 = 360;
pub(crate) const SAMPLE_REPORT_MARGIN_SEC: u64 = 60;
const SAMPLE_REPORT_MARGIN_MS: u64 = SAMPLE_REPORT_MARGIN_SEC * 1000;
const RATE_LIMIT_SECONDS: u64 = 300;

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Deserialize, Serialize)]
pub(super) struct Probe {
    probe_id: String,
    slot_id: String,
    requested_model: String,
    requested_effort: Option<String>,
    mode: Mode,
    prompt_profile: PromptProfile,
    target_tokens: u64,
    max_duration_sec: u64,
    expires_at: u64,
    #[serde(default)]
    diagnostics_v2: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    short_turn_verify_supported: bool,
    #[serde(default, skip_serializing_if = "TokenizerVersion::is_legacy")]
    tokenizer_version: TokenizerVersion,
}

pub(super) struct Reservation {
    slot_id: String,
    runner_id: String,
    session_gen: u64,
}

impl Reservation {
    pub(super) fn matches_slot(&self, slot_id: &str) -> bool {
        self.slot_id == slot_id
    }

    pub(super) fn reserves_page(&self, runner: &Runner) -> bool {
        self.runner_id == runner.runner_id && runner.same_boot(self.session_gen)
    }
}

pub(super) fn reservation(tx: &Tx<'_>) -> Result<Option<Reservation>> {
    Ok(tx.get(PENDING)?.and_then(|pending| {
        pending["dispatched_at"].as_u64()?;
        Some(Reservation {
            slot_id: pending["slot_id"].as_str()?.to_owned(),
            runner_id: pending["runner_id"].as_str()?.to_owned(),
            session_gen: pending["session_gen"].as_u64()?,
        })
    }))
}

fn probe_id_valid(probe_id: &str) -> bool {
    ident(probe_id)
        && probe_id.strip_prefix("smp_").is_some_and(|suffix| {
            !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
}

impl Probe {
    fn from_pending(pending: &Value, at: u64) -> Option<Self> {
        let probe: Self = serde_json::from_value(pending.clone()).ok()?;
        (pending["purpose"] == "speed_sample"
            && pending["sample_kind"] == "gemini_cdp_stream"
            && pending["sample_group_id"].as_str().is_some_and(ident)
            && pending["created_at"]
                .as_u64()
                .is_some_and(|created| created <= at)
            && pending["sample_id"] == probe.probe_id.as_str()
            && probe_id_valid(&probe.probe_id)
            && ident(&probe.slot_id)
            && gemini::historical(&probe.requested_model).is_some()
            && match probe.mode {
                Mode::Task => probe.requested_effort.is_none(),
                Mode::Chat => {
                    pending["dispatched_at"].is_u64()
                        && probe.requested_effort.as_deref().is_none_or(gemini::effort)
                }
            }
            && probe.target_tokens > 0
            && probe.max_duration_sec > 0
            && pending["timed_out"] != true
            && at < probe.expires_at)
            .then_some(probe)
    }
}

pub(crate) fn owner_may_hold_sample_page(tx: &Tx<'_>, pending: &Value, at: u64) -> Result<bool> {
    let (Some(owner), Some(generation)) = (
        pending["runner_id"].as_str(),
        pending["session_gen"].as_u64(),
    ) else {
        return Ok(false);
    };
    Ok(Runner::load(tx, owner)?.is_some_and(|runner| {
        runner.same_boot(generation) && !runner.drained && !runner.disconnected(at)
    }))
}

pub(super) fn confirm_idle(tx: &mut Tx<'_>, runner: &Runner, at: u64) -> Result<()> {
    let Some(mut pending) = tx.get(PENDING)? else {
        return Ok(());
    };
    if pending["runner_id"] != runner.runner_id.as_str()
        || !runner.online(at)
        || pending["awaiting_close"] == true
    {
        return Ok(());
    }
    let Some(generation) = pending["session_gen"].as_u64() else {
        return Ok(());
    };
    if pending["timed_out"] == true {
        let idle = runner.counters.browser_active_pages == 0
            && runner
                .slots
                .iter()
                .any(|slot| pending["slot_id"] == slot.slot_id.as_str() && slot.state == "ready");
        if !runner.same_boot(generation)
            || (idle && pending["idle_session_gen"] == runner.session_gen)
        {
            tx.del(PENDING)?;
        } else if idle {
            pending["idle_session_gen"] = json!(runner.session_gen);
            tx.put(PENDING, &pending)?;
        } else if pending["idle_session_gen"].is_u64() {
            pending["idle_session_gen"] = Value::Null;
            tx.put(PENDING, &pending)?;
        }
    } else if runner.same_boot(generation)
        && pending["load_changed"] != true
        && let Some(initial) = pending["concurrent_tasks"].as_u64()
        && sampling::business_count(tx, crate::text(&pending, "slot_id")?)? != initial
    {
        pending["load_changed"] = json!(true);
        tx.put(PENDING, &pending)?;
    }
    Ok(())
}

pub(super) fn runner_restarted(tx: &mut Tx<'_>, runner_id: &str, at: u64) -> Result<()> {
    let Some(pending) = tx
        .get(PENDING)?
        .filter(|pending| pending["runner_id"] == runner_id)
    else {
        return Ok(());
    };
    if pending["timed_out"] == true {
        return tx.del(PENDING);
    }
    sampling::finish_gemini(
        tx,
        &pending,
        &json!({"outcome":"failed","sample_quality":"failed","skip_or_error_reason":"runner_restarted"}),
        at,
    )
}

fn sample_duration_valid(duration_sec: u64) -> bool {
    (MIN_SAMPLE_DURATION_SEC..=MAX_SAMPLE_DURATION_SEC).contains(&duration_sec)
}

fn sample_reserve_ms(duration_sec: u64) -> u64 {
    duration_sec
        .saturating_mul(1000)
        .saturating_add(SAMPLE_REPORT_MARGIN_MS)
}

fn quiet_task(tx: &Tx<'_>, task: &Value, runner: &Runner, at: u64, duration_sec: u64) -> Result<bool> {
    let observed = &task["runner_approval"];
    let waiting = observed["lease_generation"] == task["lease_generation"]
        && observed["outcome"] == "waiting_approval"
        && lifecycle::last_activity_at(task) <= observed["at"].as_u64();
    let acknowledged = task["acknowledged_steer_seq"].as_u64().unwrap_or_default();
    let delivered = if !task["recovery_steers_through"].is_u64()
        && task["lease_generation"].is_u64()
        && task["steer_lease_generation"] == task["lease_generation"]
    {
        task["delivered_steer_seq"].as_u64().unwrap_or(acknowledged)
    } else {
        acknowledged
    };
    let has_pending = task["steers"].as_array().is_some_and(|steers| {
        steers.iter().any(|steer| {
            steer["delivery_route"] == "pending_steers"
                && steer
                    .get("heartbeat_seq")
                    .unwrap_or(&steer["message_seq"])
                    .as_u64()
                    .is_some_and(|sequence| sequence > delivered)
        })
    });
    Ok(phase(task) == "claimed_by_model"
        && task["mode"] == "task"
        && task["lease_expires_at"]
            .as_u64()
            .is_some_and(|end| end > at.saturating_add(sample_reserve_ms(duration_sec)))
        && !waiting
        && !has_pending
        && !super::approval::holds_page(tx, task, runner, at)
        && !lease::reopen_in_progress(task, runner, at)?
        && lease::next_steer(task)?.is_none())
}

fn compatible_holds(
    tx: &Tx<'_>,
    slot_id: &str,
    slot: &presence::Slot,
    runner: &Runner,
    reports: Option<&[LeaseReport]>,
    at: u64,
    duration_sec: u64,
) -> Result<bool> {
    if slot.page_busy() || !slot.owned_by(&runner.runner_id) {
        return Ok(false);
    }
    for hold in &slot.holds {
        if !hold.has_chat_url || hold.release_notice.is_some() || hold.lease.lease_generation == 0 {
            return Ok(false);
        }
        let Some(task) = tx.get(&format!("task:{}", hold.lease.task_id))? else {
            return Ok(false);
        };
        if !lease::matches_task(
            &task,
            &runner.runner_id,
            slot_id,
            slot.slot_fence_gen,
            &hold.lease,
        ) || !quiet_task(tx, &task, runner, at, duration_sec)?
        {
            return Ok(false);
        }
        if let Some(reports) = reports {
            let sequence = task["runner_last_dispatch_seq"]
                .as_u64()
                .unwrap_or_default();
            if !reports.iter().any(|report| {
                report.lease == hold.lease
                    && report.slot_id.as_deref() == Some(slot_id)
                    && report.slot_fence_gen == Some(slot.slot_fence_gen)
                    && report.message_seq == Some(sequence)
                    && report.page_open == Some(false)
                    && report.has_chat_url == Some(true)
            }) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

#[cfg(test)]
pub(crate) fn sample_slot_available(
    tx: &Tx<'_>,
    slot_id: &str,
    count: u64,
    at: u64,
    model: &str,
    effort: Option<&str>,
) -> Result<bool> {
    sample_slot_available_for(tx, slot_id, count, at, model, effort, DEFAULT_SAMPLE_DURATION_SEC)
}

pub(crate) fn sample_slot_available_for(
    tx: &Tx<'_>,
    slot_id: &str,
    count: u64,
    at: u64,
    model: &str,
    effort: Option<&str>,
    duration_sec: u64,
) -> Result<bool> {
    if effort.is_some() || !sample_duration_valid(duration_sec) {
        return Ok(false);
    }
    let slot = presence::Slot::load(tx, slot_id)?;
    if slot.holds.len() as u64 != count {
        return Ok(false);
    }
    let Some(owner) = slot.active_owner_runner_id.as_deref() else {
        return Ok(count == 0);
    };
    let Some(runner) = Runner::load(tx, owner)? else {
        return Ok(false);
    };
    if count == 0 && (runner.disconnected(at) || runner.drained) {
        return Ok(true);
    }
    if !runner.admitted(at)
        || runner.drain
        || (duration_sec > LEGACY_MAX_SAMPLE_DURATION_SEC && !runner.gemini_speed_v2)
        || gemini::wire_model(model, runner.gemini_v2_models).is_none()
        || !runner.gemini_task_speed_v1
        || !runner
            .slots
            .iter()
            .any(|entry| entry.slot_id == slot_id && entry.state == "ready")
        || runner.avail_ram_mb < SAMPLE_RAM_MB
        || runner.counters.browser_active_pages != 0
    {
        return Ok(false);
    }
    compatible_holds(tx, slot_id, &slot, &runner, None, at, duration_sec)
}

pub(super) fn dispatch(
    tx: &mut Tx<'_>,
    runner: &Runner,
    paired: &Device,
    reports: &[LeaseReport],
    policy: &Policy,
    at: u64,
) -> Result<Option<Probe>> {
    let Some(mut pending) = tx.get(PENDING)? else {
        return Ok(None);
    };
    if ["runner_id", "session_gen", "dispatched_at"]
        .iter()
        .any(|key| !pending[*key].is_null())
        || runner.drain
        || !runner.gemini_task_speed_v1
        || !runner.admitted(at)
        || runner.avail_ram_mb < SAMPLE_RAM_MB
        || runner.counters.browser_active_pages != 0
        || reports.iter().any(|report| report.page_open != Some(false))
    {
        return Ok(None);
    }
    let Some(mut probe) = Probe::from_pending(&pending, at) else {
        return Ok(None);
    };
    if probe.mode != Mode::Task
        || !sample_duration_valid(probe.max_duration_sec)
        || (probe.max_duration_sec > LEGACY_MAX_SAMPLE_DURATION_SEC && !runner.gemini_speed_v2)
    {
        return Ok(None);
    }
    let Some(wire_model) = gemini::wire_model(&probe.requested_model, runner.gemini_v2_models)
    else {
        return Ok(None);
    };
    if let Some(budget) = pending["report_budget_ms"].as_u64() {
        let deadline = at.saturating_add(budget.min(sample_reserve_ms(probe.max_duration_sec)));
        probe.expires_at = deadline;
        pending["expires_at"] = json!(deadline);
    }
    if probe.expires_at.saturating_sub(at)
        < probe
            .max_duration_sec
            .saturating_mul(1000)
            .saturating_add(5_000)
    {
        return Ok(None);
    }
    let slot_id = probe.slot_id.as_str();
    if !paired.permits(slot_id)
        || !runner.slots.iter().any(|slot| {
            slot.slot_id == slot_id && slot.provider == "gemini_web" && slot.state == "ready"
        })
    {
        return Ok(None);
    }
    let Some(account) = presence::account_ready(tx, slot_id, at)? else {
        return Ok(None);
    };
    if !account["models"].is_array() || !gemini::allowed(&account, &probe.requested_model) {
        return Ok(None);
    }
    let mut target = presence::Slot::load(tx, slot_id)?;
    if !target.can_take(tx, slot_id, runner, lease::slot_limit(&account, policy), at)?
        || (!target.holds.is_empty()
            && !compatible_holds(
                tx,
                slot_id,
                &target,
                runner,
                Some(reports),
                at,
                probe.max_duration_sec,
            )?)
        || reports.iter().any(|report| {
            report.slot_id.as_deref() == Some(slot_id) && target.find(&report.lease).is_none()
        })
    {
        return Ok(None);
    }
    if let Some(owner) = target.active_owner_runner_id.as_deref()
        && owner != runner.runner_id.as_str()
        && Runner::load(tx, owner)?
            .is_some_and(|previous| !previous.disconnected(at) && !previous.drained)
    {
        return Ok(None);
    }
    for registered in &runner.slots {
        if registered.slot_id != slot_id {
            let other = presence::Slot::load(tx, &registered.slot_id)?;
            if other.owned_by(&runner.runner_id) && other.page_busy() {
                return Ok(None);
            }
        }
    }
    let mut concurrent = 0_u64;
    for task in tx.active_tasks()? {
        if sampling::is_sample(&task) || super::approval::holds_page(tx, &task, runner, at) {
            return Ok(None);
        }
        if task["provider"] != "gemini_web" {
            continue;
        }
        if matches!(phase(&task), "queued" | "lease_reserved") {
            return Ok(None);
        }
        if task["slot_id"] == slot_id {
            if !target.holds.iter().any(|hold| {
                lease::matches_task(
                    &task,
                    &runner.runner_id,
                    slot_id,
                    target.slot_fence_gen,
                    &hold.lease,
                )
            }) {
                return Ok(None);
            }
            concurrent += 1;
        }
    }
    if concurrent != target.holds.len() as u64 {
        return Ok(None);
    }
    probe.tokenizer_version = if runner.gemini_speed_v2 {
        TokenizerVersion::TokEstV2
    } else {
        TokenizerVersion::TokEstV1
    };
    if runner.gemini_speed_v2
        && runner.gemini_natural_prompt_v3
        && probe.prompt_profile == PromptProfile::HighEntropyZhEnV1
    {
        probe.prompt_profile = PromptProfile::NaturalProseZhV1;
        pending["prompt_profile"] = json!(probe.prompt_profile);
        pending["prompt_version"] = json!(3);
    } else if runner.gemini_speed_v2 {
        pending["prompt_version"] = json!(2);
    }
    pending["tokenizer_version"] = json!(probe.tokenizer_version);
    pending["concurrent_tasks"] = json!(concurrent);
    pending["runner_id"] = json!(runner.runner_id);
    pending["session_gen"] = json!(runner.session_gen);
    pending["dispatched_at"] = json!(at);
    pending["short_turn_verify_supported"] = json!(true);
    tx.put(PENDING, &pending)?;
    probe.requested_model = wire_model.to_owned();
    probe.diagnostics_v2 = true;
    probe.short_turn_verify_supported = true;
    Ok(Some(probe))
}

pub(super) async fn http(
    State(app): State<App>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> Http {
    let credentials = Credentials::parse(&headers)?;
    let bytes = body.map_err(|_| anyhow!("INVALID_REQUEST"))?;
    let json_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"));
    if !json_type || bytes.len() > 4096 {
        return Err(anyhow!("INVALID_REQUEST").into());
    }
    let request = Report::decode(&bytes)?;
    let mut references = headers.get_all("x-sample-ref").iter();
    if references
        .next()
        .and_then(|reference| reference.to_str().ok())
        != Some(request.probe_id.as_str())
        || references.next().is_some()
    {
        return Err(anyhow!("INVALID_REQUEST").into());
    }
    Ok(reply(app.write(|tx| {
        let applied = apply(tx, &credentials, &request, now())?;
        Ok(json!({"ok": true, "applied": applied}))
    })?))
}

fn record_slot_rate_limit(tx: &mut Tx<'_>, slot_id: &str, at: u64) -> Result<()> {
    let key = format!("acct:{slot_id}");
    let until = deadline(at, RATE_LIMIT_SECONDS);
    if let Some(mut account) = tx.get(&key)?
        && account["provider"] == "gemini_web"
        && account["principal_id"] == slot_id
        && account["cooldown_until"].as_u64().unwrap_or_default() < until
    {
        lifecycle::record_rate_limit(&mut account, until);
        tx.put(&key, &account)?;
    }
    Ok(())
}

fn apply(tx: &mut Tx<'_>, credentials: &Credentials, request: &Report, at: u64) -> Result<bool> {
    let paired = credentials.authorize(tx)?;
    let Some(runner) = Runner::load(tx, &credentials.runner_id)? else {
        return Ok(false);
    };
    ensure!(
        paired.machine_role == runner.machine_role,
        "RUNNER_FORBIDDEN"
    );
    if runner.session_gen != request.session_gen {
        return Ok(false);
    }
    ensure!(paired.permits(&request.slot_id), "RUNNER_FORBIDDEN");
    sampling::expire(tx, at)?;
    let late_key = format!("speed:late:{}", request.probe_id);
    if let Some(held) = tx.get(PENDING)?
        && (held["awaiting_close"] == true || (held["mode"] == "chat" && held["timed_out"] == true))
        && held["runner_id"] == credentials.runner_id.as_str()
        && held["probe_id"] == request.probe_id
    {
        if held["session_gen"]
            .as_u64()
            .is_some_and(|generation| runner.same_boot(generation))
        {
            let probe: Probe = serde_json::from_value(held)?;
            if request.rate_limited() && request.matches_probe(&probe) {
                record_slot_rate_limit(tx, &probe.slot_id, at)?;
                if tx.get(&late_key)?.is_some() {
                    tx.del(&late_key)?;
                }
            }
            if request.confirms_close(&probe) {
                tx.del(PENDING)?;
            }
        }
        return Ok(false);
    }
    let (pending, probe, late) = if request.rate_limited()
        && let Some(saved) = tx.get(&late_key)?
    {
        let probe: Probe = serde_json::from_value(saved.clone())?;
        if saved["timed_out"] != true
            || at < probe.expires_at
            || at >= probe.expires_at.saturating_add(300_000)
        {
            return Ok(false);
        }
        (saved, probe, true)
    } else {
        let Some(pending) = tx.get(PENDING)? else {
            return Ok(false);
        };
        let Some(probe) = Probe::from_pending(&pending, at) else {
            return Ok(false);
        };
        (pending, probe, false)
    };
    if pending["runner_id"] != credentials.runner_id.as_str()
        || !pending["session_gen"]
            .as_u64()
            .is_some_and(|generation| runner.same_boot(generation))
        || !pending["dispatched_at"].as_u64().is_some_and(|sent| {
            pending["created_at"]
                .as_u64()
                .is_some_and(|created| created <= sent)
                && sent <= at
        })
        || !request.matches_probe(&probe)
    {
        return Ok(false);
    }
    if request.rate_limited() {
        record_slot_rate_limit(tx, &probe.slot_id, at)?;
        if late {
            tx.del(&late_key)?;
            return Ok(false);
        }
    }
    if probe.mode == Mode::Chat {
        if !late && request.confirms_close(&probe) {
            tx.del(PENDING)?;
        }
        return Ok(false);
    }
    let metrics = request.metrics(probe.target_tokens, probe.requested_effort.as_deref());
    sampling::finish_gemini(tx, &pending, &metrics, at)?;
    if request.requires_close_confirmation() {
        let mut held = pending;
        held["timed_out"] = json!(true);
        held["awaiting_close"] = json!(true);
        held["close_pending_at"] = json!(at);
        held["expires_at"] = json!(at.saturating_add(sampling::CLOSE_WAIT_MS));
        tx.put(PENDING, &held)?;
    }
    Ok(true)
}
