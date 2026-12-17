use anyhow::{Result, anyhow, ensure};
use axum::{
    body::Bytes,
    extract::{State, rejection::BytesRejection},
    http::{HeaderMap, header},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{App, Tx, ident, lifecycle, now, phase, sampling};

use super::{Credentials, Device, Http, LeaseReport, Runner, deadline, presence, reply};

#[cfg(test)]
mod tests;
mod wire;

use wire::{GeminiModel, Mode, PromptProfile, Report};

const PENDING: &str = "speed:pending";
const SAMPLE_RAM_MB: u64 = 4608;
const RATE_LIMIT_SECONDS: u64 = 300;

#[derive(Deserialize, Serialize)]
pub(super) struct Probe {
    probe_id: String,
    slot_id: String,
    requested_model: GeminiModel,
    mode: Mode,
    prompt_profile: PromptProfile,
    target_tokens: u64,
    max_duration_sec: u64,
    expires_at: u64,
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
    let Some(pending) = tx.get(PENDING)? else {
        return Ok(());
    };
    if pending["timed_out"] == true
        && runner.online(at)
        && pending["runner_id"] == runner.runner_id.as_str()
        && pending["session_gen"].as_u64().is_some_and(|generation| {
            !runner.same_boot(generation) || runner.counters.browser_active_pages == 0
        })
    {
        tx.del(PENDING)?;
    }
    Ok(())
}

pub(super) fn dispatch(
    tx: &mut Tx<'_>,
    runner: &Runner,
    paired: &Device,
    reports: &[LeaseReport],
    at: u64,
) -> Result<Option<Probe>> {
    let Some(mut pending) = tx.get(PENDING)? else {
        return Ok(None);
    };
    if ["runner_id", "session_gen", "dispatched_at"]
        .iter()
        .any(|key| !pending[*key].is_null())
        || runner.drain
        || !runner.admitted(at)
        || runner.avail_ram_mb < SAMPLE_RAM_MB
        || runner.counters.browser_active_pages != 0
        || reports.iter().any(|report| report.page_open != Some(false))
    {
        return Ok(None);
    }
    let Some(probe) = Probe::from_pending(&pending, at) else {
        return Ok(None);
    };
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
        || reports
            .iter()
            .any(|report| report.slot_id.as_deref() == Some(slot_id))
    {
        return Ok(None);
    }
    let Some(account) = presence::account_ready(tx, slot_id, at)? else {
        return Ok(None);
    };
    if !account["models"].as_array().is_some_and(|models| {
        models
            .iter()
            .any(|model| model == probe.requested_model.as_str())
    }) {
        return Ok(None);
    }
    let mut target = presence::Slot::load(tx, slot_id)?;
    if !target.holds.is_empty() || !target.can_take(tx, slot_id, runner, 1, at)? {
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
    for task in tx.active_tasks()? {
        if (task["provider"] == "gemini_web"
            && (task["slot_id"] == slot_id
                || (phase(&task) == "queued" && task["purpose"] != "speed_sample")))
            || super::approval::holds_page(&task, runner, at)
        {
            return Ok(None);
        }
    }
    pending["runner_id"] = json!(runner.runner_id);
    pending["session_gen"] = json!(runner.session_gen);
    pending["dispatched_at"] = json!(at);
    tx.put(PENDING, &pending)?;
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
        || pending["session_gen"] != request.session_gen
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
        let key = format!("acct:{}", probe.slot_id);
        let until = deadline(at, RATE_LIMIT_SECONDS);
        if let Some(mut account) = tx.get(&key)?
            && account["provider"] == "gemini_web"
            && account["principal_id"] == probe.slot_id.as_str()
            && account["cooldown_until"].as_u64().unwrap_or_default() < until
        {
            lifecycle::record_rate_limit(&mut account, until);
            tx.put(&key, &account)?;
        }
        if late {
            tx.del(&late_key)?;
            return Ok(false);
        }
    }
    sampling::finish_gemini(tx, &pending, &request.metrics(probe.target_tokens), at)?;
    Ok(true)
}
