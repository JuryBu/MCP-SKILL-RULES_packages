use std::collections::HashSet;

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{Tx, active};

use super::{
    Credentials, Device, Heartbeat, LeaseRef, MAX_LEASE_REPORTS, MAX_SLOTS, MIN_RAM_MB, Policy,
    Register, Runner, SlotReport, check_id, deadline, device, lease, session, speed,
};

mod probes;

#[derive(Default, Deserialize, Serialize)]
pub(super) struct Slot {
    pub active_owner_runner_id: Option<String>,
    pub slot_fence_gen: u64,
    #[serde(default, alias = "hold", deserialize_with = "page_holds")]
    pub holds: Vec<PageHold>,
}

fn page_holds<'de, Input>(input: Input) -> Result<Vec<PageHold>, Input::Error>
where
    Input: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Saved {
        Many(Vec<PageHold>),
        Legacy(Option<PageHold>),
    }
    Ok(match Saved::deserialize(input)? {
        Saved::Many(holds) => holds,
        Saved::Legacy(hold) => hold.into_iter().collect(),
    })
}

#[derive(Clone, PartialEq, Eq, Deserialize, Serialize)]
pub(super) struct PageHold {
    pub lease: LeaseRef,
    pub open_requested: bool,
    pub page_open: bool,
    pub has_chat_url: bool,
    pub release_notice: Option<(u64, u64)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_sequence: Option<u64>,
}

impl PageHold {
    pub fn accepts_page_report(&self, sequence: Option<u64>) -> bool {
        self.page_sequence
            .is_none_or(|opened| sequence.unwrap_or(0) >= opened)
    }

    pub fn observe_open(&mut self, sequence: Option<u64>) {
        self.page_open = true;
        self.open_requested = false;
        self.page_sequence = self.page_sequence.max(sequence);
    }

    pub fn close_page(&mut self) {
        self.page_open = false;
        self.open_requested = false;
    }
}

impl Slot {
    pub fn load(tx: &Tx<'_>, slot_id: &str) -> Result<Self> {
        Ok(tx
            .get(&format!("runner_slot:{slot_id}"))?
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default())
    }

    pub fn save(&self, tx: &mut Tx<'_>, slot_id: &str) -> Result<()> {
        tx.put(
            &format!("runner_slot:{slot_id}"),
            &serde_json::to_value(self)?,
        )
    }

    pub fn owned_by(&self, runner_id: &str) -> bool {
        self.active_owner_runner_id.as_deref() == Some(runner_id)
    }

    pub fn holds(&self, runner_id: &str, target: &LeaseRef) -> bool {
        self.owned_by(runner_id) && self.find(target).is_some()
    }

    pub fn find(&self, target: &LeaseRef) -> Option<&PageHold> {
        self.holds.iter().find(|hold| &hold.lease == target)
    }

    pub fn find_mut(&mut self, target: &LeaseRef) -> Option<&mut PageHold> {
        self.holds.iter_mut().find(|hold| &hold.lease == target)
    }

    pub fn page_busy(&self) -> bool {
        self.holds
            .iter()
            .any(|hold| hold.page_open || hold.open_requested)
    }

    fn reap_disconnected(&mut self, tx: &Tx<'_>, slot_id: &str, at: u64) -> Result<bool> {
        if self.holds.is_empty() {
            return Ok(false);
        }
        let Some(owner_id) = self.active_owner_runner_id.as_deref() else {
            return Ok(false);
        };
        let Some(owner) = Runner::load(tx, owner_id)? else {
            return Ok(false);
        };
        if owner.runner_id != owner_id || !owner.disconnected(at) {
            return Ok(false);
        }
        let before = self.holds.len();
        for index in (0..before).rev() {
            let target = &self.holds[index].lease;
            if tx
                .get(&format!("task:{}", target.task_id))?
                .is_some_and(|task| {
                    terminal(&task)
                        && lease::matches_task(
                            &task,
                            owner_id,
                            slot_id,
                            self.slot_fence_gen,
                            target,
                        )
                })
            {
                self.holds.remove(index);
            }
        }
        Ok(before != self.holds.len())
    }

    pub fn can_take(
        &mut self,
        tx: &Tx<'_>,
        slot_id: &str,
        runner: &Runner,
        limit: usize,
        at: u64,
    ) -> Result<bool> {
        Ok(self.can_queue(tx, slot_id, &runner.runner_id, at)?
            && self.holds.len() < limit
            && !self.page_busy())
    }

    pub fn can_queue(
        &mut self,
        tx: &Tx<'_>,
        slot_id: &str,
        runner_id: &str,
        at: u64,
    ) -> Result<bool> {
        self.reap_disconnected(tx, slot_id, at)?;
        if !self.holds.is_empty() && !self.owned_by(runner_id) {
            return Ok(false);
        }
        let Some(previous_id) = self.active_owner_runner_id.as_deref() else {
            return Ok(true);
        };
        if previous_id == runner_id {
            return Ok(true);
        }
        let Some(previous) = Runner::load(tx, previous_id)? else {
            return Ok(false);
        };
        if previous.runner_id != previous_id {
            return Ok(false);
        }
        if previous.machine_role == "dev_fallback" {
            if !previous.disconnected(at) {
                return Ok(previous.online(at) && previous.drained);
            }
            if tx
                .active_tasks()?
                .iter()
                .any(|task| task["provider"] == "gemini_web" && task["runner_id"] == previous_id)
            {
                return Ok(false);
            }
            for (key, value) in tx.scan("runner_slot:")? {
                let mut other: Slot = serde_json::from_value(value)?;
                let Some(other_id) = key.strip_prefix("runner_slot:") else {
                    continue;
                };
                if other_id != slot_id && other.owned_by(previous_id) {
                    other.reap_disconnected(tx, other_id, at)?;
                    if !other.holds.is_empty() {
                        return Ok(false);
                    }
                }
            }
        }
        Ok(true)
    }
}

fn terminal(task: &Value) -> bool {
    !active(task)
        && matches!(
            crate::phase(task),
            "completed" | "cancelled" | "failed" | "expired"
        )
}

fn offline_reaps(tx: &Tx<'_>, at: u64) -> Result<Vec<(String, Slot)>> {
    let mut reaps = Vec::new();
    for (key, value) in tx.scan("runner_slot:")? {
        let Some(slot_id) = key.strip_prefix("runner_slot:") else {
            continue;
        };
        let mut slot: Slot = serde_json::from_value(value)?;
        if slot.reap_disconnected(tx, slot_id, at)? {
            reaps.push((slot_id.to_owned(), slot));
        }
    }
    Ok(reaps)
}

pub(super) fn needs_offline_reap(tx: &Tx<'_>, at: u64) -> Result<bool> {
    Ok(!offline_reaps(tx, at)?.is_empty())
}

pub(super) fn reap_offline(tx: &mut Tx<'_>, at: u64) -> Result<()> {
    for (slot_id, slot) in offline_reaps(tx, at)? {
        slot.save(tx, &slot_id)?;
    }
    Ok(())
}

fn valid_states(slot: &SlotReport) -> bool {
    matches!(
        slot.state.as_str(),
        "ready" | "busy" | "reauth_paused" | "challenge_paused" | "cooldown" | "disabled"
    )
}

fn validate_slots(reported: &[SlotReport], device: &Device, registration: bool) -> Result<()> {
    ensure!(reported.len() <= MAX_SLOTS, "INVALID_REQUEST");
    let mut slots = HashSet::new();
    let mut ports = HashSet::new();
    for slot in reported {
        check_id(&slot.slot_id)?;
        ensure!(device.permits(&slot.slot_id), "RUNNER_FORBIDDEN");
        ensure!(
            slots.insert(slot.slot_id.as_str()) && valid_states(slot),
            "INVALID_REQUEST"
        );
        ensure!(
            slot.provider == "gemini_web" || (!registration && slot.provider.is_empty()),
            "INVALID_REQUEST"
        );
        if let Some(port) = slot.cdp_port {
            ensure!(
                (19230..=19249).contains(&port) && ports.insert(port),
                "INVALID_REQUEST"
            );
        } else {
            ensure!(!registration, "INVALID_REQUEST");
        }
    }
    Ok(())
}

pub(super) fn account_enabled(tx: &Tx<'_>, slot_id: &str, at: u64) -> Result<Option<Value>> {
    Ok(tx.get(&format!("acct:{slot_id}"))?.filter(|account| {
        account["provider"] == "gemini_web"
            && account["principal_id"] == slot_id
            && account["enabled"] == true
            && account["cooldown_until"].as_u64().unwrap_or(0) <= at
            && account["scopes"]
                .as_array()
                .is_some_and(|scopes| scopes.iter().any(|scope| scope == "work"))
    }))
}

pub(super) fn account_ready(tx: &Tx<'_>, slot_id: &str, at: u64) -> Result<Option<Value>> {
    Ok(account_enabled(tx, slot_id, at)?
        .filter(|account| account["hard_cap"].as_u64().unwrap_or(0) > 0))
}

pub(super) fn should_drain(tx: &Tx<'_>, runner: &Runner, at: u64) -> Result<bool> {
    if runner.machine_role != "dev_fallback" {
        return Ok(false);
    }
    for (_, value) in tx.scan("runner:")? {
        let primary: Runner = serde_json::from_value(value)?;
        if primary.machine_role != "training" || !primary.admitted(at) {
            continue;
        }
        let Some(paired) = device(tx, &primary.runner_id)? else {
            continue;
        };
        if !paired.enabled || paired.machine_role != primary.machine_role {
            continue;
        }
        for slot in &primary.slots {
            if matches!(slot.state.as_str(), "ready" | "busy")
                && paired.permits(&slot.slot_id)
                && account_ready(tx, &slot.slot_id, at)?.is_some()
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn pull_receipt_prefix(runner_id: &str, session_gen: u64) -> String {
    format!("runner_pull:{runner_id}:{session_gen}:")
}

pub(super) fn pull_receipt_key(runner: &Runner, request_id: &str) -> String {
    format!(
        "{}{request_id}",
        pull_receipt_prefix(&runner.runner_id, runner.session_gen)
    )
}

fn reset_owned_slots(tx: &mut Tx<'_>, runner_id: &str) -> Result<()> {
    for (key, value) in tx.scan("runner_slot:")? {
        if value["active_owner_runner_id"] != runner_id {
            continue;
        }
        let Some(slot_id) = key.strip_prefix("runner_slot:") else {
            continue;
        };
        let mut slot: Slot = serde_json::from_value(value)?;
        let mut dirty = false;
        for hold in &mut slot.holds {
            dirty |= hold.page_open
                || hold.open_requested
                || hold.page_sequence.is_some()
                || hold.release_notice.is_some();
            hold.close_page();
            hold.page_sequence = None;
            hold.release_notice = None;
        }
        if dirty {
            slot.save(tx, slot_id)?;
        }
    }
    Ok(())
}

pub(super) fn register(
    tx: &mut Tx<'_>,
    credentials: &Credentials,
    request: Register,
    policy: &Policy,
    at: u64,
) -> Result<Value> {
    let paired = credentials.authorize(tx)?;
    ensure!(
        request.runner_id == credentials.runner_id && request.machine_role == paired.machine_role,
        "RUNNER_FORBIDDEN"
    );
    ensure!(
        request.protocol_version == "0.2"
            && (1..=MAX_SLOTS as u64).contains(&request.max_browser_pages),
        "INVALID_REQUEST"
    );
    check_id(&request.boot_instance_id)?;
    validate_slots(&request.slots, &paired, true)?;
    let previous = Runner::load(tx, &request.runner_id)?;
    let session_gen = previous
        .as_ref()
        .map_or(0, |runner| runner.session_gen)
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("GENERATION_EXHAUSTED"))?;
    let same_boot = previous
        .as_ref()
        .filter(|runner| runner.boot_instance_id == request.boot_instance_id);
    let boot_first_session_gen = same_boot.map_or(session_gen, |runner| {
        if runner.boot_first_session_gen == 0 {
            runner.session_gen
        } else {
            runner.boot_first_session_gen
        }
    });
    if let Some(previous) = &previous {
        for (key, _) in tx.scan(&pull_receipt_prefix(
            &previous.runner_id,
            previous.session_gen,
        ))? {
            tx.del(&key)?;
        }
        if previous.boot_instance_id != request.boot_instance_id {
            for mut task in tx.active_tasks()? {
                if task["provider"] == "gemini_web"
                    && task["runner_id"] == previous.runner_id.as_str()
                {
                    lease::recover_unsent(tx, &mut task)?;
                }
            }
            reset_owned_slots(tx, &previous.runner_id)?;
            speed::runner_restarted(tx, &previous.runner_id, at)?;
        }
    }
    let runner = Runner {
        runner_id: request.runner_id,
        machine_role: request.machine_role,
        gemini_v2_models: request.capabilities["gemini_v2_models"] == true,
        gemini_chat_effort: request.capabilities["gemini_chat_effort"] == true,
        gemini_speed_v2: request.capabilities["gemini_speed_v2"] == true,
        gemini_task_speed_v1: request.capabilities["gemini_task_speed_v1"] == true,
        gemini_short_turn_verify: request.capabilities["gemini_short_turn_verify"] == true,
        gemini_natural_prompt_v3: request.capabilities["gemini_natural_prompt_v3"] == true,
        session_gen,
        boot_first_session_gen,
        boot_instance_id: request.boot_instance_id,
        max_browser_pages: request.max_browser_pages.min(policy.max_pages),
        last_seen_at: at,
        online_until: deadline(at, policy.offline_sec),
        heartbeat_seq: None,
        slots: request.slots,
        avail_ram_mb: 0,
        mem_load_pct: 0,
        admit_new_dispatch: false,
        admit_reason: None,
        counters: same_boot.map_or_else(Default::default, |runner| runner.counters.clone()),
        drain: false,
        drained: false,
        pull_receipt_count: 0,
    };
    runner.save(tx)?;
    Ok(json!({
        "session_gen": session_gen,
        "heartbeat_interval_sec": policy.heartbeat_sec,
        "offline_threshold_sec": policy.offline_sec,
        "early_close_verified": policy.early_close_verified
    }))
}

pub(super) fn heartbeat(
    tx: &mut Tx<'_>,
    credentials: &Credentials,
    request: Heartbeat,
    policy: &Policy,
    at: u64,
) -> Result<Value> {
    let (paired, mut runner) = session(
        tx,
        credentials,
        request.runner_id.as_deref(),
        request.session_gen,
    )?;
    let drain = should_drain(tx, &runner, at)?;
    if runner
        .heartbeat_seq
        .is_some_and(|last| request.heartbeat_seq <= last)
    {
        return Ok(
            json!({"ok": true, "drain": drain, "release_pages": [], "steer_dispatches": []}),
        );
    }
    ensure!(
        request.mem_load_pct <= 100
            && request.counters.browser_active_pages <= MAX_SLOTS as u64
            && request.active_leases.len() <= MAX_LEASE_REPORTS,
        "INVALID_REQUEST"
    );
    validate_slots(&request.slots, &paired, false)?;
    let mut reports = HashSet::new();
    for report in &request.active_leases {
        report.validate()?;
        if let Some(slot_id) = &report.slot_id {
            ensure!(paired.permits(slot_id), "RUNNER_FORBIDDEN");
        }
        ensure!(
            reports.insert((&report.lease.task_id, report.lease.lease_generation)),
            "INVALID_REQUEST"
        );
    }
    for report in &request.slots {
        let registered = runner
            .slots
            .iter()
            .find(|slot| slot.slot_id == report.slot_id)
            .ok_or_else(|| anyhow::anyhow!("RUNNER_FORBIDDEN"))?;
        ensure!(
            report.cdp_port.is_none() || report.cdp_port == registered.cdp_port,
            "INVALID_REQUEST"
        );
    }
    for registered in &mut runner.slots {
        let report = request
            .slots
            .iter()
            .find(|slot| slot.slot_id == registered.slot_id);
        registered.state = report
            .map_or("disabled", |slot| slot.state.as_str())
            .to_owned();
        if let Some(sample) = report.and_then(|slot| slot.quota_observation.as_ref()) {
            super::quota::record(tx, &registered.slot_id, sample, at)?;
        }
    }
    runner.heartbeat_seq = Some(request.heartbeat_seq);
    runner.last_seen_at = at;
    runner.online_until = deadline(at, policy.offline_sec);
    runner.avail_ram_mb = request.avail_ram_mb;
    runner.mem_load_pct = request.mem_load_pct;
    runner.admit_new_dispatch = request.admit_new_dispatch
        && request.avail_ram_mb >= MIN_RAM_MB
        && request
            .admit_reason
            .as_deref()
            .is_none_or(|reason| reason == "ok");
    runner.admit_reason = request.admit_reason;
    runner.counters = request.counters;
    runner.drain = drain;
    runner.drained = drain
        && runner.counters.browser_active_pages == 0
        && request
            .active_leases
            .iter()
            .all(|report| report.page_open == Some(false));

    let mut release_pages = Vec::new();
    let mut steer_dispatches = Vec::new();
    let mut known = HashSet::new();
    let reported_pages = request
        .active_leases
        .iter()
        .filter(|report| report.page_open == Some(true))
        .count() as u64;
    speed::confirm_idle(tx, &runner, at)?;
    let speed_reservation = speed::reservation(tx)?;
    let approval_policy = Policy {
        max_pages: runner
            .max_browser_pages
            .min(policy.max_pages)
            .saturating_sub(u64::from(
                speed_reservation
                    .as_ref()
                    .is_some_and(|reservation| reservation.reserves_page(&runner)),
            )),
        ..*policy
    };
    let mut probe_batch = probes::Batch::new(
        &runner,
        &approval_policy,
        at,
        &request.active_leases,
        reported_pages,
    );
    for registered in &runner.slots {
        let slot_id = &registered.slot_id;
        if !paired.permits(slot_id) {
            continue;
        }
        let mut slot = Slot::load(tx, slot_id)?;
        if !slot.owned_by(&runner.runner_id) {
            continue;
        }
        let fence = slot.slot_fence_gen;
        if slot.holds.is_empty() {
            continue;
        }
        let previous_holds = slot.holds.clone();
        let consider_probes = registered.state == "ready"
            && !speed_reservation
                .as_ref()
                .is_some_and(|reservation| reservation.matches_slot(slot_id))
            && probe_batch
                .as_ref()
                .is_some_and(|batch| batch.can_consider(slot_id));
        let mut probe = None;
        let mut inspecting = false;
        for index in (0..slot.holds.len()).rev() {
            let hold = &mut slot.holds[index];
            let lease_report = request
                .active_leases
                .iter()
                .find(|report| report.lease == hold.lease);
            let report = lease_report.filter(|report| {
                report
                    .slot_id
                    .as_ref()
                    .is_none_or(|reported| reported == slot_id)
                    && report
                        .slot_fence_gen
                        .is_none_or(|reported| reported == fence)
            });
            let Some(current) = tx
                .get(&format!("task:{}", hold.lease.task_id))?
                .filter(|task| {
                    lease::matches_task(task, &runner.runner_id, slot_id, fence, &hold.lease)
                })
            else {
                slot.holds.remove(index);
                continue;
            };
            known.insert((hold.lease.task_id.clone(), hold.lease.lease_generation));
            inspecting |= super::approval::holds_page(tx, &current, &runner, at);
            let sequence = current["runner_last_dispatch_seq"].as_u64().unwrap_or(0);
            let is_terminal = terminal(&current);
            if policy.early_close_verified
                && !is_terminal
                && let Some(entry) = report
                && let Some(reported) = entry.message_seq
                && reported != sequence
            {
                if entry.page_open == Some(false)
                    && lease::delayed_close_is_safe(&current, hold, sequence, reported)?
                    && !lease::reopen_in_progress(&current, &runner, at)?
                {
                    hold.close_page();
                    if hold.accepts_page_report(Some(reported)) && entry.has_chat_url == Some(true)
                    {
                        hold.has_chat_url = true;
                    }
                    if consider_probes && entry.has_chat_url != Some(false) {
                        probes::Candidate::consider(
                            &mut probe, tx, &runner, &current, hold, slot_id, at,
                        );
                    }
                } else if reported < sequence
                    && hold.page_open
                    && entry.page_open == Some(true)
                    && let Some(steer) = lease::retry_steer(tx, current, &runner, policy, at)?
                {
                    steer_dispatches.push(steer);
                }
                continue;
            }
            let page_report = report.filter(|entry| {
                entry
                    .message_seq
                    .is_none_or(|reported| reported <= sequence)
                    && (hold.accepts_page_report(entry.message_seq)
                        || (!policy.early_close_verified
                            && !is_terminal
                            && hold.open_requested
                            && entry.page_open == Some(true)))
            });
            if let Some(report) = page_report {
                if let Some(available) = report.has_chat_url {
                    hold.has_chat_url = available;
                }
                if report.page_open.unwrap_or(true) {
                    hold.observe_open(report.message_seq);
                } else if is_terminal {
                    hold.close_page();
                } else {
                    hold.page_open = false;
                    let current_phase = crate::phase(&current);
                    if current_phase == "claimed_by_model" {
                        hold.open_requested = lease::reopen_in_progress(&current, &runner, at)?;
                    } else if current_phase == "unknown_needs_reconcile"
                        || (current_phase == "send_permitted_unclaimed"
                            && lease::gate_settled(&current, sequence)?)
                    {
                        hold.open_requested = false;
                    }
                }
            }
            if is_terminal {
                let explicit_closed =
                    page_report.is_some_and(|report| report.page_open == Some(false));
                let omitted_and_accounted = lease_report.is_none()
                    && ((!hold.page_open && !hold.open_requested)
                        || runner.counters.browser_active_pages <= reported_pages);
                if hold.release_notice.is_some_and(|(session_gen, sequence)| {
                    session_gen == runner.session_gen && sequence < request.heartbeat_seq
                }) && (explicit_closed || omitted_and_accounted)
                {
                    slot.holds.remove(index);
                } else {
                    release_pages.push(release(&hold.lease, slot_id, crate::phase(&current)));
                    if hold
                        .release_notice
                        .is_none_or(|(session_gen, _)| session_gen != runner.session_gen)
                    {
                        hold.release_notice = Some((runner.session_gen, request.heartbeat_seq));
                    }
                }
            } else if hold.page_open && page_report.is_some() {
                if policy.early_close_verified
                    && page_report.is_some_and(|report| report.page_open == Some(true))
                    && current["mode"] == "task"
                    && crate::phase(&current) == "claimed_by_model"
                    && (hold.has_chat_url
                        || current["claimed_at"]
                            .as_u64()
                            .is_some_and(|claimed| deadline(claimed, 5) <= at))
                    && lease::next_steer(&current)?.is_none()
                {
                    let mut instruction = release(&hold.lease, slot_id, "early_close_after_claim");
                    instruction["message_seq"] = json!(sequence);
                    release_pages.push(instruction);
                } else if let Some(steer) = lease::steer_on_page(tx, current, &runner, policy, at)?
                {
                    steer_dispatches.push(steer);
                }
            } else if consider_probes && (lease_report.is_none() || page_report.is_some()) {
                probes::Candidate::consider(&mut probe, tx, &runner, &current, hold, slot_id, at);
            }
        }
        if let Some(batch) = &mut probe_batch {
            batch.record_slot(&slot, probe, inspecting);
        }
        if !slot.holds.is_empty() {
            runner.drained = false;
        }
        if slot.holds != previous_holds {
            slot.save(tx, slot_id)?;
        }
    }
    for report in &request.active_leases {
        if known.contains(&(report.lease.task_id.clone(), report.lease.lease_generation)) {
            continue;
        }
        let task = tx.get(&format!("task:{}", report.lease.task_id))?;
        let slot_id = report
            .slot_id
            .as_deref()
            .or_else(|| task.as_ref().and_then(|task| task["slot_id"].as_str()));
        if let Some(slot_id) = slot_id.filter(|slot_id| paired.permits(slot_id)) {
            if report.page_open != Some(false)
                && let Some(batch) = &mut probe_batch
            {
                batch.exclude_slot(slot_id);
            }
            if !task.as_ref().is_some_and(|task| {
                active(task)
                    && task["runner_id"] == runner.runner_id.as_str()
                    && task["lease_generation"] == report.lease.lease_generation
            }) {
                release_pages.push(release(&report.lease, slot_id, "stale_generation"));
            }
        }
    }
    runner.save(tx)?;
    let no_page_directives = release_pages.is_empty() && steer_dispatches.is_empty();
    let mut response = json!({
        "ok": true,
        "drain": drain,
        "release_pages": release_pages,
        "steer_dispatches": steer_dispatches
    });
    if let Some(batch) = probe_batch {
        let directives = batch.dispatch(tx, runner.session_gen, request.heartbeat_seq, at)?;
        if !directives.is_empty() {
            response["approval_probes"] = json!(directives);
        }
    }
    if no_page_directives
        && response["approval_probes"].is_null()
        && let Some(probe) =
            speed::dispatch(tx, &runner, &paired, &request.active_leases, policy, at)?
    {
        response["speed_probes"] = json!([probe]);
    }
    Ok(response)
}

fn release(target: &LeaseRef, slot_id: &str, reason: &str) -> Value {
    json!({
        "task_id": target.task_id,
        "lease_generation": target.lease_generation,
        "slot_id": slot_id,
        "reason": reason
    })
}
