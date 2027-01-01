use super::{DEFAULT_BYTES, excerpt, size};
use crate::lifecycle::doorbell;
use crate::runner::{MAX_ACTIVE_PER_SLOT, early_close_verified};
use crate::{App, Tx, gemini, ident, now, phase, sha};
use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use url::{Host, Url};

pub(super) const PROVIDERS: [&str; 2] = ["dot", "gemini_web"];
pub(super) const GEMINI_MODELS: [&str; 3] = gemini::MODELS;
pub(super) const DOT_EFFORTS: [&str; 7] = [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "persistent",
    "ultra",
];
const DOT_LEGACY_EFFORTS: [&str; 6] = ["low", "medium", "high", "max", "persistent", "ultra"];
const DOT_62_EFFORTS: [&str; 6] = ["low", "medium", "high", "xhigh", "max", "ultra"];
pub(super) const GEMINI_MODES: [&str; 1] = ["task"];
pub(super) const INGRESS_MAX: usize = 8;
const INGRESS_FRESH_MS: u64 = 120_000;

pub(super) mod budget;
mod stride;
#[cfg(test)]
mod tests;

#[derive(Default)]
struct Held {
    units: u64,
    tasks: u64,
    queued: u64,
    reserved: u64,
    unclaimed: u64,
    claimed: u64,
    unknown: u64,
}

impl Held {
    fn record(&mut self, task: &Value, units: u64) {
        match phase(task) {
            "queued" => self.queued += 1,
            "lease_reserved" => self.reserved += 1,
            "send_permitted_unclaimed" => self.unclaimed += 1,
            "claimed_by_model" => self.claimed += 1,
            "unknown_needs_reconcile" => self.unknown += 1,
            _ => return,
        }
        self.units = self.units.saturating_add(units);
        self.tasks += 1;
    }
}

pub(crate) struct Pool<'config> {
    pub(super) accounts: Vec<Value>,
    config: &'config Value,
    held: BTreeMap<String, Held>,
    active_claimed_ms: BTreeMap<String, u128>,
    budgets: BTreeMap<String, budget::AccountBudget>,
    subscriptions: BTreeMap<String, Value>,
    dot_polls: BTreeMap<String, doorbell::PollRecord>,
    poll_started_at: u64,
    providers: BTreeMap<String, Held>,
    runners: Vec<Runner>,
    ingress: Vec<Value>,
    time: u64,
}

struct Runner {
    id: String,
    state: Value,
    device: Value,
    online: bool,
}

impl Runner {
    fn supports(&self, model: &str, effort: Option<&str>) -> bool {
        gemini::wire_model(model, self.state["gemini_v2_models"] == true).is_some()
            && (effort.is_none() || self.state["gemini_chat_effort"] == true)
    }

    fn serves(&self, slot_id: &str) -> bool {
        self.online
            && self.device["slots"]
                .as_array()
                .is_some_and(|slots| slots.iter().any(|slot| slot.as_str() == Some(slot_id)))
    }

    fn ready(&self, slot_id: &str) -> bool {
        self.serves(slot_id)
            && self.state["avail_ram_mb"].as_u64().unwrap_or_default() >= 3_584
            && self.state["drain"] != true
            && slot_state(&self.state["slots"], slot_id)
                .is_some_and(|state| matches!(state, "ready" | "busy"))
            && self.accepts_queue()
    }

    fn accepts_queue(&self) -> bool {
        let Some(admitting) = self.state["admit_new_dispatch"].as_bool() else {
            return false;
        };
        let reason = &self.state["admit_reason"];
        if reason.is_null() {
            return admitting
                || self.state["max_browser_pages"]
                    .as_u64()
                    .is_some_and(|limit| limit > 0 && self.active_pages() >= limit);
        }
        reason == "max_browser_pages_reached" || (admitting && reason == "ok")
    }

    fn active_pages(&self) -> u64 {
        self.state["counters"]["browser_active_pages"]
            .as_u64()
            .or_else(|| self.state["browser_active_pages"].as_u64())
            .unwrap_or_default()
    }

    fn view(&self) -> Value {
        let reason = self.state["admit_reason"].as_str().filter(|value| {
            matches!(
                *value,
                "ok" | "max_browser_pages_reached" | "avail_ram_below_threshold" | "draining"
            )
        });
        json!({
            "runner_id": self.id,
            "capabilities": {
                "gemini_v2_models": self.state["gemini_v2_models"] == true,
                "gemini_chat_effort": self.state["gemini_chat_effort"] == true,
                "gemini_speed_v2": self.state["gemini_speed_v2"] == true,
                "gemini_task_speed_v1": self.state["gemini_task_speed_v1"] == true,
                "gemini_short_turn_verify": self.state["gemini_short_turn_verify"] == true,
                "gemini_natural_prompt_v3": self.state["gemini_natural_prompt_v3"] == true,
            },
            "machine_role": self.device["machine_role"],
            "enabled": self.device["enabled"],
            "online": self.online,
            "admit_new_dispatch": self.online && self.state["admit_new_dispatch"] == true,
            "admit_reason": self.online.then_some(reason).flatten(),
            "drain": self.state["drain"].as_bool().unwrap_or(false),
            "avail_ram_mb": self.online.then(|| self.state["avail_ram_mb"].as_u64()).flatten(),
            "mem_load_pct": self.online.then(|| self.state["mem_load_pct"].as_u64()).flatten(),
            "browser_active_pages": self.online.then(|| self.active_pages()),
        })
    }
}

fn slot_state<'slots>(slots: &'slots Value, slot_id: &str) -> Option<&'slots str> {
    if let Some(list) = slots.as_array() {
        return list
            .iter()
            .find(|slot| slot["slot_id"].as_str() == Some(slot_id))
            .and_then(|slot| slot["state"].as_str());
    }
    let slot = slots.get(slot_id)?;
    slot.as_str().or_else(|| slot["state"].as_str())
}

pub(super) fn cap_defaults(provider: &str) -> (u64, u64) {
    if provider == "dot" { (3, 6) } else { (1, 1) }
}

pub(super) fn gemini_cap_limit(config: &Value) -> u64 {
    if early_close_verified(config) {
        MAX_ACTIVE_PER_SLOT
    } else {
        1
    }
}

fn caps(account: &Value, config: &Value) -> (u64, u64) {
    let (soft, hard) = cap_defaults(account["provider"].as_str().unwrap_or_default());
    let hard = account["hard_cap"].as_u64().unwrap_or(hard);
    let hard = if account["provider"] == "gemini_web" {
        hard.min(gemini_cap_limit(config))
    } else {
        hard
    };
    (account["soft_cap"].as_u64().unwrap_or(soft).min(hard), hard)
}

fn effective_caps(account: &Value, config: &Value, time: u64) -> (u64, u64) {
    let (soft, hard) = caps(account, config);
    if doorbell::recommended(account, time)
        || (doorbell::has_pending_reprobe(account, time)
            && account["dot_reprobe_pending_progress"] != true)
    {
        (soft.min(1), hard.min(1))
    } else {
        (soft, hard)
    }
}

fn can_work(account: &Value) -> bool {
    account["enabled"] == true
        && account["scopes"]
            .as_array()
            .is_some_and(|scopes| scopes.iter().any(|scope| scope == "work"))
}

pub(crate) fn dot_wake_allowed(tx: &Tx<'_>, account: &Value, time: u64) -> Result<bool> {
    if account["provider"] != "dot"
        || !can_work(account)
        || account["hard_cap"] == 0
        || account["hard_brake"] == true
        || account["cooldown_until"].as_u64().unwrap_or_default() > time
    {
        return Ok(false);
    }
    let Some(slot) = account["principal_id"].as_str() else {
        return Ok(false);
    };
    if budget::configured_seconds(account).is_none() {
        return Ok(true);
    }
    let budgets =
        budget::load_dot_budgets(tx, std::slice::from_ref(account), &BTreeMap::new(), time)?;
    Ok(budgets
        .get(slot)
        .is_some_and(|budget| budget.remaining_ms > 0))
}

fn unavailable_until(account: &Value) -> u64 {
    account["cooldown_until"]
        .as_u64()
        .unwrap_or_default()
        .max(doorbell::avoid_until(account))
}

pub(super) fn ingress_url(raw: &str) -> Option<Url> {
    if raw.len() > 2_048
        || raw
            .chars()
            .any(|character| character.is_whitespace() || character == '\\')
    {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    let Host::Domain(host) = url.host()? else {
        return None;
    };
    let host = host.trim_end_matches('.');
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
        || !host.contains('.')
        || [".localhost", ".local", ".internal", ".onion"]
            .iter()
            .any(|suffix| host.ends_with(suffix))
    {
        return None;
    }
    Some(url)
}

pub(super) fn ingress_urls(app: &App, tx: &Tx<'_>) -> Result<Vec<String>> {
    let settings = tx
        .get("config:ingress")?
        .unwrap_or_else(|| app.config["logical_ingress_urls"].clone());
    Ok(settings
        .as_array()
        .into_iter()
        .flatten()
        .take(INGRESS_MAX)
        .filter_map(|entry| {
            ingress_url(entry.as_str()?).map(|url| url.as_str().trim_end_matches('/').to_owned())
        })
        .collect())
}

pub(super) fn ingress_key(url: &str) -> String {
    format!("ingress_health:{}", sha(url))
}

fn ingress_snapshot(app: &App, tx: &Tx<'_>, time: u64) -> Result<Vec<Value>> {
    ingress_urls(app, tx)?
        .iter()
        .enumerate()
        .map(|(index, url)| {
            let record = tx.get(&ingress_key(url))?.unwrap_or(Value::Null);
            let checked_at = record["checked_at"].as_u64();
            let fresh = checked_at.is_some_and(|at| time.saturating_sub(at) <= INGRESS_FRESH_MS);
            let health = match record["healthy"].as_bool().filter(|_| fresh) {
                Some(true) => "healthy",
                Some(false) => "unhealthy",
                None => "unknown",
            };
            Ok(
                json!({ "index": index + 1, "status": health, "checked_at": checked_at,
            "latency_ms": record["latency_ms"].as_u64().filter(|_| fresh) }),
            )
        })
        .collect()
}

fn runners(tx: &Tx<'_>, time: u64) -> Result<Vec<Runner>> {
    tx.scan("device:")?
        .into_iter()
        .map(|(key, device)| {
            let id = key.trim_start_matches("device:").to_owned();
            let state = tx.get(&format!("runner:{id}"))?.unwrap_or(Value::Null);
            let online = device["enabled"] == true
                && state["heartbeat_seq"].is_u64()
                && time < state["online_until"].as_u64().unwrap_or_default();
            Ok(Runner {
                id,
                state,
                device,
                online,
            })
        })
        .collect()
}

fn normalized(model: &str) -> String {
    model
        .trim()
        .chars()
        .filter(|character| character.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

pub(crate) fn validate_dot_effort(model: &str, effort: &str) -> Result<()> {
    let allowed = if matches!(normalized(model).as_str(), "gpt62astra" | "gpt62sol") {
        &DOT_62_EFFORTS
    } else {
        &DOT_LEGACY_EFFORTS
    };
    anyhow::ensure!(
        DOT_EFFORTS.contains(&effort),
        "INVALID_ARGUMENT effort 不支持"
    );
    anyhow::ensure!(
        allowed.contains(&effort),
        "EFFORT_UNSUPPORTED_FOR_MODEL effort"
    );
    Ok(())
}

pub(super) fn valid_model(model: &str) -> bool {
    valid_model_query(model)
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b' ' | b'-' | b'_' | b'.'))
}

pub(super) fn valid_model_query(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 80
        && model.chars().any(char::is_alphanumeric)
        && model.chars().all(|character| {
            character.is_alphanumeric() || matches!(character, ' ' | '-' | '_' | '.')
        })
}

fn model_ids(config: &Value, provider: &str) -> BTreeSet<String> {
    let catalog = &config["model_catalog"][provider];
    let mut models = BTreeSet::new();
    for entry in catalog.as_array().into_iter().flatten() {
        if let Some(id) = entry
            .as_str()
            .or_else(|| entry["id"].as_str())
            .filter(|id| valid_model(id))
        {
            models.insert(id.to_owned());
        }
    }
    if let Some(map) = catalog.as_object() {
        models.extend(map.keys().filter(|id| valid_model(id)).cloned());
    }
    if provider != "gemini_web"
        && let Some(map) = config["model_aliases"][provider].as_object()
    {
        models.extend(
            map.values()
                .filter_map(Value::as_str)
                .filter(|id| valid_model(id))
                .map(str::to_owned),
        );
    }
    models
}

fn alias(config: &Value, provider: &str, requested: &str) -> Option<String> {
    let requested = normalized(requested);
    if let Some(map) = config["model_aliases"][provider].as_object() {
        for (alias, value) in map {
            if normalized(alias) == requested {
                return value
                    .as_str()
                    .filter(|id| valid_model(id))
                    .map(str::to_owned);
            }
        }
    }
    let catalog = &config["model_catalog"][provider];
    if let Some(map) = catalog.as_object() {
        for (model, aliases) in map {
            if valid_model(model) && matches_alias(aliases, &requested) {
                return Some(model.clone());
            }
        }
    }
    for entry in catalog.as_array().into_iter().flatten() {
        if let Some(model) = entry["id"].as_str().filter(|id| valid_model(id)) {
            if matches_alias(&entry["aliases"], &requested) {
                return Some(model.to_owned());
            }
        }
    }
    None
}

fn matches_alias(aliases: &Value, requested: &str) -> bool {
    aliases
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|alias| normalized(alias) == requested)
}

pub(crate) fn gemini_target(config: &Value, requested: &str) -> Result<Option<&'static str>> {
    if gemini::retired(requested) {
        bail!("MODEL_UNAVAILABLE {}", gemini::RETIRED_HINT);
    }
    if let Some(model) = gemini::resolve(requested) {
        return Ok(Some(model));
    }
    let Some(target) = alias(config, "gemini_web", requested) else {
        return Ok(None);
    };
    if gemini::retired(&target) {
        bail!("MODEL_UNAVAILABLE {}", gemini::RETIRED_HINT);
    }
    gemini::resolve(&target)
        .map(Some)
        .ok_or_else(|| anyhow::anyhow!("MODEL_UNAVAILABLE"))
}

fn model_allowed(account: &Value, model: &str) -> bool {
    if account["provider"] == "gemini_web" {
        return gemini::allowed(account, model);
    }
    account["models"].as_array().is_none_or(|models| {
        models
            .iter()
            .filter_map(Value::as_str)
            .any(|entry| entry.trim().eq_ignore_ascii_case(model))
    })
}

fn task_units(task: &Value) -> u64 {
    if task["provider"] == "dot" {
        task["subagent_count"].as_u64().unwrap_or(1).max(1)
    } else {
        1
    }
}

impl<'config> Pool<'config> {
    pub(super) fn load(app: &'config App, tx: &Tx<'_>) -> Result<Self> {
        Self::load_observing(app, tx, |_| {})
    }

    pub(super) fn load_observing(
        app: &'config App,
        tx: &Tx<'_>,
        observe: impl FnMut(&Value),
    ) -> Result<Self> {
        Self::load_at(app, tx, now(), observe)
    }

    pub(super) fn load_at(
        app: &'config App,
        tx: &Tx<'_>,
        time: u64,
        mut observe: impl FnMut(&Value),
    ) -> Result<Self> {
        let accounts = tx
            .scan("acct:")?
            .into_iter()
            .map(|(_, account)| account)
            .collect();
        let mut pool = Self {
            accounts,
            config: &app.config,
            time,
            held: BTreeMap::new(),
            active_claimed_ms: BTreeMap::new(),
            budgets: BTreeMap::new(),
            subscriptions: BTreeMap::new(),
            dot_polls: app.dot_polls.snapshot_all(),
            poll_started_at: app.dot_polls.started_at(),
            providers: BTreeMap::new(),
            runners: runners(tx, time)?,
            ingress: ingress_snapshot(app, tx, time)?,
        };
        let mut cursor = "active:".to_owned();
        loop {
            let page = tx.page("active:", &cursor, 32)?;
            if page.is_empty() {
                break;
            }
            for (key, _) in page {
                if let Some(task) = tx.get(&format!("task:{}", &key[7..]))? {
                    pool.record(&task);
                    if !crate::sampling::is_sample(&task) {
                        observe(&task);
                    }
                }
                cursor = key;
            }
        }
        if let Some(mut pending) = tx.get("speed:pending")? {
            pending["provider"] = json!("gemini_web");
            pending["internal_phase"] = json!("lease_reserved");
            pool.record(&pending);
        }
        pool.budgets = budget::load_dot_budgets(tx, &pool.accounts, &pool.active_claimed_ms, time)?;
        for account in &pool.accounts {
            if account["provider"] == "dot"
                && let Some(slot) = account["principal_id"].as_str().filter(|slot| ident(slot))
            {
                let health = crate::events::slot_subscription_health(tx, slot, time)?;
                pool.subscriptions.insert(slot.to_owned(), health);
            }
        }
        Ok(pool)
    }

    pub(super) fn record(&mut self, task: &Value) {
        if let (Some(slot), Some(provider)) = (task["slot_id"].as_str(), task["provider"].as_str())
        {
            let units = task_units(task);
            self.held
                .entry(slot.to_owned())
                .or_default()
                .record(task, units);
            if provider == "dot"
                && !crate::sampling::is_sample(task)
                && phase(task) == "claimed_by_model"
                && let Some(claimed_at) = task["claimed_at"].as_u64()
            {
                let elapsed =
                    u128::from(self.time.saturating_sub(claimed_at).min(budget::WINDOW_MS));
                let total = self.active_claimed_ms.entry(slot.to_owned()).or_default();
                *total = total.saturating_add(elapsed);
            }
            let totals = self.providers.entry(provider.to_owned()).or_default();
            if crate::sampling::is_sample(task) {
                totals.units = totals.units.saturating_add(units);
            } else {
                totals.record(task, units);
            }
        }
    }

    pub(super) fn record_assignment(
        &mut self,
        tx: &mut Tx<'_>,
        task: &Value,
        cohort: stride::Cohort,
    ) -> Result<()> {
        self.advance_stride(tx, task, cohort)?;
        self.record(task);
        Ok(())
    }

    pub(super) fn sample_account(
        &mut self,
        tx: &Tx<'_>,
        provider: &str,
        requested: &str,
        slot: Option<&str>,
        effort: Option<&str>,
        duration_sec: u64,
    ) -> Result<(Value, String)> {
        let model = if provider == "gemini_web" {
            self.gemini_choice(requested)?.1
        } else {
            self.resolve(provider, requested)
        }
        .ok_or_else(|| anyhow::anyhow!("MODEL_UNAVAILABLE"))?;
        if provider == "dot" {
            if self.config["dot_defaults"]["model"] != model
                && !self.catalog(provider).contains(&model)
            {
                bail!("MODEL_UNAVAILABLE");
            }
            if let Some(effort) = effort {
                validate_dot_effort(&model, effort)?;
            }
        }
        let gemini = provider == "gemini_web";
        if gemini
            && self
                .providers
                .get(provider)
                .is_some_and(|held| held.queued > 0 || held.reserved > 0)
        {
            bail!("SAMPLE_BUSY");
        }
        let mut loaded = Vec::new();
        let mut duration_unsupported = false;
        let mut duration_supported = false;
        let all_accounts = std::mem::take(&mut self.accounts);
        for account in all_accounts {
            let Some(id) = account["principal_id"].as_str() else {
                continue;
            };
            if account["provider"] != provider || slot.is_some_and(|expected| id != expected) {
                continue;
            }
            if gemini && duration_sec > 300 {
                if !can_work(&account) || !model_allowed(&account, &model) {
                    continue;
                }
                let mut supported = false;
                for runner in self.runners.iter().filter(|runner| {
                    runner.state["gemini_task_speed_v1"] == true
                        && runner.serves(id)
                        && runner.supports(&model, effort)
                }) {
                    if runner.state["gemini_speed_v2"] == true {
                        supported = true;
                    } else {
                        duration_unsupported = true;
                    }
                }
                if !supported {
                    continue;
                }
                duration_supported = true;
            }
            let held = self.held.get(id);
            if held.is_some_and(|load| load.tasks != load.claimed) {
                continue;
            }
            let count = held.map_or(0, |load| load.tasks);
            if gemini
                && (!account["models"].is_array()
                    || !self.runners.iter().any(|runner| {
                        runner.state["gemini_task_speed_v1"] == true
                            && runner.ready(id)
                            && runner.supports(&model, effort)
                            && (duration_sec <= 300 || runner.state["gemini_speed_v2"] == true)
                            && runner.active_pages() == 0
                            && runner.state["admit_new_dispatch"] == true
                            && runner.state["avail_ram_mb"].as_u64().unwrap_or_default()
                                >= crate::runner::SAMPLE_RAM_MB
                            && slot_state(&runner.state["slots"], id) == Some("ready")
                    })
                    || !crate::runner::sample_slot_available_for(
                        tx,
                        id,
                        count,
                        self.time,
                        &model,
                        effort,
                        duration_sec,
                    )?)
            {
                continue;
            }
            if count == 0 {
                self.accounts.push(account);
            } else {
                loaded.push(account);
            }
        }
        let candidates = [(provider, model.clone())];
        if slot.is_none() {
            let rotation = crate::sampling::rotation::SlotState::load(tx, provider, &model)?;
            let require_live_dot = !gemini && self.require_live_dot();
            let mut ranked = Vec::new();
            for (is_loaded, group) in [(false, &self.accounts), (true, &loaded)] {
                for account in group {
                    let Some(id) = account["principal_id"].as_str().filter(|id| ident(id)) else {
                        continue;
                    };
                    if !can_work(account)
                        || !model_allowed(account, &model)
                        || (require_live_dot && !self.has_live_doorbell(id))
                        || self.awaiting_reconciliation(account, id)
                        || unavailable_until(account) > self.time
                    {
                        continue;
                    }
                    let used = self.held.get(id).map_or(0, |load| load.units);
                    let (soft, hard) = effective_caps(account, self.config, self.time);
                    if used.saturating_add(1) > hard {
                        continue;
                    }
                    let over_soft = used.saturating_add(1) > soft;
                    let budget_band = if !gemini {
                        self.budgets.get(id).map_or(0, |b| b.band)
                    } else {
                        0
                    };
                    if gemini
                        && !self.runners.iter().any(|runner| {
                            runner.state["gemini_task_speed_v1"] == true
                                && runner.ready(id)
                                && runner.supports(&model, effort)
                        })
                    {
                        continue;
                    }
                    // 排序优先级：
                    // 1. 排除 24h 疑似哑槽（仅在全池无可用健康槽时兜底）；
                    // 2. Dot 尊重 24h 血条分级（绝不把 <5% 极危槽踹爆撞限额）；
                    // 3. 避开 60m 内同模型失败槽，再避开同通道跨模型软降级失败槽（防毒槽黏滞）；
                    // 4. 空载优先于带载，全带载时未超 soft 优先；
                    // 5. 通道级单调序号 LRU 跨槽均匀轮转（免疫同毫秒相等与时钟回拨）。
                    ranked.push((
                        doorbell::recommended(account, self.time),
                        budget_band,
                        rotation.model_failed_recently(id, self.time),
                        rotation.provider_failed_recently(id, self.time),
                        is_loaded,
                        over_soft,
                        rotation.last_picked_seq(id),
                        id.to_owned(),
                        account.clone(),
                    ));
                }
            }
            if let Some((_, _, _, _, _, _, _, _, chosen)) = ranked.into_iter().min_by_key(
                |(
                    suspect,
                    budget_band,
                    model_failed,
                    provider_failed,
                    is_loaded,
                    over_soft,
                    pick_seq,
                    id,
                    _,
                )| {
                    (
                        *suspect,
                        *budget_band,
                        *model_failed,
                        *provider_failed,
                        *is_loaded,
                        *over_soft,
                        *pick_seq,
                        id.clone(),
                    )
                },
            ) {
                if !self.ingress_usable() {
                    bail!("INGRESS_UNHEALTHY 没有可用的逻辑入口");
                }
                return Ok((chosen, model));
            }
        }
        if !self.accounts.is_empty()
            && !loaded.is_empty()
            && let Ok((account, _)) = self.choose(&candidates, 1, effort)
        {
            return Ok((account, model));
        }
        self.accounts.extend(loaded);
        if self.accounts.is_empty() && duration_unsupported && !duration_supported {
            bail!("SAMPLE_DURATION_UNSUPPORTED");
        }
        let (account, _) = self.choose(&candidates, 1, effort)?;
        Ok((account, model))
    }

    pub(super) fn catalog(&self, provider: &str) -> BTreeSet<String> {
        let configured = model_ids(self.config, provider);
        let accounts = self
            .accounts
            .iter()
            .filter(|account| account["provider"] == provider && can_work(account))
            .flat_map(|account| account["models"].as_array().into_iter().flatten())
            .filter_map(Value::as_str)
            .filter(|id| valid_model(id));
        if provider == "gemini_web" {
            let present: Vec<_> = self
                .accounts
                .iter()
                .filter(|account| account["provider"] == provider && can_work(account))
                .collect();
            return GEMINI_MODELS
                .into_iter()
                .filter(|model| {
                    (configured.is_empty()
                        || configured
                            .iter()
                            .any(|known| gemini::resolve(known) == Some(*model)))
                        && present.iter().any(|account| model_allowed(account, model))
                })
                .map(str::to_owned)
                .collect();
        }
        configured
            .into_iter()
            .chain(accounts.map(str::to_owned))
            .collect()
    }

    pub(super) fn default_effort(&self, model: &str) -> Result<Option<&str>> {
        let defaults = &self.config["dot_defaults"];
        let configured = defaults["model"]
            .as_str()
            .and_then(|name| self.resolve("dot", name));
        if configured
            .as_deref()
            .is_none_or(|configured| !configured.eq_ignore_ascii_case(model))
        {
            return Ok(None);
        }
        let effort = super::optional_text(defaults, "effort", 16)?;
        if let Some(value) = effort {
            validate_dot_effort(model, value)?;
        }
        Ok(effort)
    }

    pub(super) fn gemini_choice(&self, requested: &str) -> Result<(bool, Option<String>)> {
        let Some(model) = gemini_target(self.config, requested)? else {
            return Ok((false, None));
        };
        Ok((true, self.catalog("gemini_web").take(model)))
    }

    pub(super) fn resolve(&self, provider: &str, requested: &str) -> Option<String> {
        if provider == "gemini_web" {
            return self.gemini_choice(requested).ok()?.1;
        }
        let mapped = alias(self.config, provider, requested);
        let target = mapped.as_deref().unwrap_or(requested).trim();
        let mut catalog = self.catalog(provider);
        let key = normalized(target);
        if provider == "dot" {
            catalog.extend(
                self.accounts
                    .iter()
                    .filter(|account| account["provider"] == "dot")
                    .flat_map(|account| account["models"].as_array().into_iter().flatten())
                    .filter_map(Value::as_str)
                    .filter(|id| valid_model(id))
                    .map(str::to_owned),
            );
        }
        if let Some(model) = catalog
            .iter()
            .find(|model| model.eq_ignore_ascii_case(target))
        {
            return Some(model.clone());
        }
        let mut matching = catalog.iter().filter(|model| normalized(model) == key);
        if let Some(model) = matching.next() {
            return matching.next().is_none().then(|| model.clone());
        }
        if provider == "dot"
            && valid_model(target)
            && model_ids(self.config, provider).is_empty()
            && (self
                .accounts
                .iter()
                .all(|account| account["provider"] != "dot")
                || self
                    .accounts
                    .iter()
                    .any(|account| account["provider"] == "dot" && account["models"].is_null()))
        {
            return Some(mapped.unwrap_or_else(|| requested.trim().to_owned()));
        }
        None
    }

    fn awaiting_reconciliation(&self, account: &Value, slot: &str) -> bool {
        account["provider"] == "gemini_web"
            && self.held.get(slot).is_some_and(|held| held.unknown > 0)
    }

    pub(super) fn fitting_slots(
        &self,
        candidates: &[(&str, String)],
        units: u64,
        effort: Option<&str>,
    ) -> usize {
        self.accounts
            .iter()
            .filter(|account| {
                let Some(provider) = account["provider"].as_str() else {
                    return false;
                };
                let Some(slot) = account["principal_id"].as_str().filter(|slot| ident(slot)) else {
                    return false;
                };
                let used = self.held.get(slot).map_or(0, |held| held.units);
                let units = if provider == "dot" { units } else { 1 };
                can_work(account)
                    && !self.awaiting_reconciliation(account, slot)
                    && used.saturating_add(units) <= effective_caps(account, self.config, self.time).1
                    && unavailable_until(account) <= self.time
                    && candidates.iter().any(|(choice, model)| {
                        *choice == provider
                            && model_allowed(account, model)
                            && (provider != "gemini_web"
                                || self.runners.iter().any(|runner| {
                                    runner.ready(slot) && runner.supports(model, effort)
                                }))
                    })
            })
            .count()
    }

    pub(super) fn restrict_routes(&mut self, tx: &Tx<'_>, immediate: bool) {
        for runner in &mut self.runners {
            if !runner.online {
                continue;
            }
            let active_pages = runner.active_pages();
            if let Some(slots) = runner.device["slots"].as_array_mut() {
                slots.retain(|entry| {
                    let Some(slot) = entry.as_str() else {
                        return false;
                    };
                    crate::runner::can_queue(tx, slot, &runner.id, immediate, self.time)
                        && (!immediate
                            || (runner.state["admit_new_dispatch"] == true
                                && slot_state(&runner.state["slots"], slot) == Some("ready")
                                && runner.state["max_browser_pages"]
                                    .as_u64()
                                    .is_some_and(|limit| active_pages < limit)))
                });
            }
        }
    }

    pub(super) fn choose(
        &self,
        candidates: &[(&str, String)],
        units: u64,
        effort: Option<&str>,
    ) -> Result<(Value, stride::Cohort)> {
        self.choose_where(candidates, units, effort, false, |_| true)
    }

    pub(super) fn choose_for_spawn(
        &self,
        candidates: &[(&str, String)],
        units: u64,
        effort: Option<&str>,
    ) -> Result<(Value, stride::Cohort)> {
        self.choose_where(candidates, units, effort, true, |_| true)
    }

    pub(super) fn has_live_doorbell(&self, slot: &str) -> bool {
        self.subscriptions
            .get(slot)
            .is_some_and(|state| state["live"] == true)
    }

    fn require_live_dot(&self) -> bool {
        self.config["dot_require_live_subscription"] == true
            || self.accounts.iter().any(|acct| {
                acct["provider"] == "dot"
                    && can_work(acct)
                    && acct["principal_id"]
                        .as_str()
                        .is_some_and(|s| self.has_live_doorbell(s))
            })
    }

    pub(super) fn choose_where(
        &self,
        candidates: &[(&str, String)],
        units: u64,
        effort: Option<&str>,
        allow_reprobe: bool,
        allowed: impl Fn(&str) -> bool,
    ) -> Result<(Value, stride::Cohort)> {
        let mut choices = Vec::new();
        let mut cooldown = None::<u64>;
        let mut hot = false;
        let mut offline = false;
        let mut eligible_model = false;
        let mut awaiting_reconciliation = false;
        let mut missing_capability = false;
        let mut no_live_subscription = false;
        let require_live_dot = self.require_live_dot();
        let mut groups = BTreeMap::<_, stride::Cohort>::new();
        let mut budgeted_groups = BTreeSet::new();
        for (index, account) in self.accounts.iter().enumerate() {
            let provider = account["provider"].as_str().unwrap_or_default();
            let Some((preference, (_, model))) = candidates
                .iter()
                .enumerate()
                .find(|(_, (choice, _))| *choice == provider)
            else {
                continue;
            };
            let Some(slot) = account["principal_id"].as_str().filter(|slot| ident(slot)) else {
                continue;
            };
            if !allowed(slot) || !model_allowed(account, model) || !can_work(account) {
                continue;
            }
            eligible_model = true;
            if provider == "dot" && require_live_dot && !self.has_live_doorbell(slot) {
                no_live_subscription = true;
                continue;
            }
            if self.awaiting_reconciliation(account, slot) {
                awaiting_reconciliation = true;
                continue;
            }
            let until = unavailable_until(account);
            if until > self.time {
                cooldown = Some(cooldown.map_or(until, |current| current.min(until)));
                continue;
            }
            let used = self.held.get(slot).map_or(0, |held| held.units);
            let (soft, hard) = effective_caps(account, self.config, self.time);
            let units = if provider == "dot" { units } else { 1 };
            let projected = used.saturating_add(units);
            if units > hard {
                hot = true;
                continue;
            }
            if provider == "gemini_web" {
                if !self.runners.iter().any(|runner| runner.serves(slot)) {
                    offline = true;
                    continue;
                }
                let mut supported = self
                    .runners
                    .iter()
                    .filter(|runner| runner.serves(slot) && runner.supports(model, effort))
                    .peekable();
                if supported.peek().is_none() {
                    missing_capability = true;
                    continue;
                }
                if !supported.any(|runner| runner.ready(slot)) {
                    hot = true;
                    continue;
                }
            }
            let priority = stride::priority(account);
            let group = (provider, priority);
            let full = projected > hard;
            groups
                .entry(group)
                .or_default()
                .include(index, account, full);
            if full {
                hot = true;
                continue;
            }
            if self.budgets.contains_key(slot) {
                budgeted_groups.insert(group);
            }
            let last_assigned_seq = account["last_assigned_seq"].as_u64().unwrap_or_default();
            let over_soft = projected > soft;
            let tie = (projected, last_assigned_seq, slot);
            choices.push((
                over_soft, preference, priority, group, used, projected, tie, account,
            ));
        }
        if let Some((_, _, _, group, _, _, _, chosen)) = choices.into_iter().min_by_key(
            |(over_soft, preference, priority, group, used, projected, tie, account)| {
                let slot = tie.2;
                let (band, tier, pressure, over_ms) = if budgeted_groups.contains(group) {
                    let weight = stride::weight(account);
                    let (band, (pressure, over_ms)) = match self.budgets.get(slot) {
                        Some(b) => (b.band, b.pressure(*projected, weight)),
                        None => (
                            0,
                            budget::AccountBudget::unbudgeted_pressure(*projected, weight),
                        ),
                    };
                    (
                        band,
                        budget::AccountBudget::tier(band, *over_soft),
                        pressure,
                        over_ms,
                    )
                } else {
                    let tier = budget::AccountBudget::tier(0, *over_soft);
                    let load = u128::from(*used).saturating_mul(1_000)
                        / u128::from(stride::weight(account).max(1));
                    (0, tier, load, 0)
                };
                let suspect = doorbell::recommended(account, self.time);
                let promote = allow_reprobe
                    && suspect
                    && account["provider"] == "dot"
                    && units == 1
                    && *used == 0
                    && !*over_soft
                    && band <= 1
                    && self.has_live_doorbell(slot)
                    && doorbell::reprobe_promote_ready(
                        account,
                        self.dot_polls.get(slot),
                        self.poll_started_at,
                        self.time,
                    );
                let non_promoted_suspect = suspect && !promote;
                let promote_order = if promote {
                    doorbell::avoid_until(account)
                } else {
                    0
                };
                (
                    non_promoted_suspect,
                    tier,
                    *preference,
                    *priority,
                    !promote,
                    promote_order,
                    pressure,
                    over_ms,
                    groups.get(group).map(|cohort| cohort.pass(account)),
                    *tie,
                )
            },
        ) {
            if !self.ingress_usable() {
                bail!("INGRESS_UNHEALTHY 没有可用的逻辑入口");
            }
            let cohort = groups
                .remove(&group)
                .ok_or_else(|| anyhow::anyhow!("ACCOUNT_CHANGED"))?;
            return Ok((chosen.clone(), cohort));
        }
        if awaiting_reconciliation {
            bail!("UNKNOWN_NEEDS_RECONCILE 匹配的 Gemini 槽位有原任务发送结果待核");
        }
        if missing_capability && !hot && cooldown.is_none() {
            bail!("RUNNER_CAPABILITY_MISSING 在线执行器不支持所选模型或对话思考等级");
        }
        if let Some(until) = cooldown.filter(|_| !hot && !offline) {
            let seconds = until.saturating_sub(self.time).div_ceil(1_000);
            bail!("ACCOUNT_COOLDOWN 匹配槽位正在冷却，最早约 {seconds} 秒恢复");
        }
        if offline && !hot {
            bail!("RUNNER_OFFLINE 没有在线且绑定匹配槽位的执行器");
        }
        if no_live_subscription && !hot && cooldown.is_none() {
            bail!("NO_LIVE_SUBSCRIPTION 匹配 Dot 槽位当前无活动事件订阅");
        }
        if !eligible_model
            && self.accounts.iter().any(|account| {
                can_work(account)
                    && candidates
                        .iter()
                        .any(|(provider, _)| account["provider"] == *provider)
            })
        {
            bail!("MODEL_UNAVAILABLE 匹配账号尚未启用所选模型");
        }
        bail!("NO_FREE_SLOTS 没有足够的可用名额");
    }

    fn account_view(&self, account: &Value, compact: bool) -> Value {
        let slot = account["principal_id"].as_str().unwrap_or_default();
        let used = self.held.get(slot).map_or(0, |held| held.units);
        let (soft, hard) = caps(account, self.config);
        let (eff_soft, eff_hard) = effective_caps(account, self.config, self.time);
        let until = account["cooldown_until"].as_u64().unwrap_or_default();
        let require_live_dot = self.require_live_dot();
        let available = can_work(account)
            && !self.awaiting_reconciliation(account, slot)
            && unavailable_until(account) <= self.time
            && (account["provider"] != "dot"
                || !require_live_dot
                || self.has_live_doorbell(slot))
            && (account["provider"] != "gemini_web"
                || self.runners.iter().any(|runner| runner.ready(slot)));
        let mut view = json!({
            "principal_id": account["principal_id"], "provider": account["provider"], "queue": account["queue"],
            "enabled": account["enabled"], "scopes": account["scopes"], "soft_cap": soft, "hard_cap": hard,
            "held_units": used, "cooldown_until": until,
            "weight": stride::weight(account), "priority": stride::priority(account),
            "consecutive_unclaimed": account["consecutive_unclaimed"].as_u64().unwrap_or_default(),
            "soft_free": if available { eff_soft.saturating_sub(used) } else { 0 },
            "hard_free": if available { eff_hard.saturating_sub(used) } else { 0 },
        });
        if let Some(budget) = self.budgets.get(slot) {
            view["budget"] = budget.view();
        }
        if account["provider"] == "dot"
            && let Some(sub) = self.subscriptions.get(slot)
        {
            view["subscription"] = sub.clone();
            doorbell::annotate(&mut view["subscription"], account, self.time);
            doorbell::annotate_observability(
                &mut view["subscription"],
                account,
                self.dot_polls.get(slot),
                self.poll_started_at,
                self.time,
                compact,
            );
        }
        if until > self.time
            && matches!(
                account["cooldown_reason"].as_str(),
                Some("auto_unclaimed_cooldown" | "auto_stalled_cooldown")
            )
        {
            view["cooldown_reason"] = account["cooldown_reason"].clone();
        }
        view
    }

    pub(super) fn observed_accounts(&self, tx: &Tx<'_>) -> impl Iterator<Item = Result<Value>> {
        self.accounts
            .iter()
            .filter(|account| account["principal_id"].as_str().is_some_and(ident))
            .map(move |account| {
                let mut item = self.account_view(account, true);
                if account["provider"] == "gemini_web"
                    && let Some(slot_id) = account["principal_id"].as_str()
                    && let Some(sample) = crate::runner::quota::latest(tx, slot_id)?
                {
                    item["quota_observation"] = serde_json::to_value(sample)?;
                }
                Ok(item)
            })
    }

    pub(super) fn accounts_view(&self) -> Vec<Value> {
        self.accounts
            .iter()
            .filter(|account| account["principal_id"].as_str().is_some_and(ident))
            .map(|account| {
                let mut item = self.account_view(account, false);
                item["models"] = json!(
                    account["models"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .filter(|model| valid_model(model))
                        .take(12)
                        .collect::<Vec<_>>()
                );
                item["models_truncated"] = json!(
                    account["models"]
                        .as_array()
                        .is_some_and(|models| models.len() > 12)
                );
                item
            })
            .collect()
    }

    pub(super) fn runners_view(&self) -> Vec<Value> {
        self.runners
            .iter()
            .filter(|runner| ident(&runner.id))
            .map(Runner::view)
            .collect()
    }

    pub(super) fn health_view(&self) -> Vec<Value> {
        self.ingress.clone()
    }

    fn ingress_usable(&self) -> bool {
        self.ingress
            .iter()
            .any(|entry| entry["status"] != "unhealthy")
    }
}

pub(super) fn counters(pool: &Pool<'_>) -> Value {
    let empty = Held::default();
    let mut providers = json!({});
    for provider in PROVIDERS {
        let held = pool.providers.get(provider).unwrap_or(&empty);
        let mut soft = 0u64;
        let mut hard = 0u64;
        let mut cooldown_until = None::<u64>;
        for account in pool
            .accounts
            .iter()
            .filter(|account| account["provider"] == provider)
        {
            let slot = pool.account_view(account, true);
            soft = soft.saturating_add(slot["soft_free"].as_u64().unwrap_or_default());
            hard = hard.saturating_add(slot["hard_free"].as_u64().unwrap_or_default());
            if let Some(until) = slot["cooldown_until"]
                .as_u64()
                .filter(|until| *until > pool.time && can_work(account))
            {
                cooldown_until = Some(cooldown_until.map_or(until, |current| current.min(until)));
            }
        }
        providers[provider] = json!({
            "soft_free": soft, "hard_free": hard, "held_units": held.units, "held_tasks": held.tasks,
            "queued": held.queued.saturating_add(held.reserved),
            "waiting_queue": held.queued, "lease_reserved": held.reserved,
            "cloud_in_flight": held.unclaimed.saturating_add(held.claimed),
            "send_permitted_unclaimed": held.unclaimed, "claimed_by_model": held.claimed,
            "unknown_needs_reconcile": held.unknown,
            "earliest_cooldown_until": cooldown_until,
            "browser_active_pages": if provider == "gemini_web" {
                pool.runners.iter().filter(|runner| runner.online).map(Runner::active_pages)
                    .fold(0u64, u64::saturating_add)
            } else { 0 },
        });
    }
    providers
}

pub(super) fn status(app: &App, include_usage: bool, include_slots: bool) -> Result<Value> {
    app.read(|tx| {
        let mut pool = Pool::load(app, tx)?;
        let mut response = json!({"ok": true, "providers": counters(&pool), "runners": [], "ingress": pool.health_view(),
            "ingress_usable": pool.ingress_usable()
        });
        for provider in PROVIDERS {
            let models = pool.catalog(provider);
            let stats = &mut response["providers"][provider];
            stats["models"] = json!(models.iter().take(12).map(|model| excerpt(model, 64, false)).collect::<Vec<_>>());
            stats["model_count"] = json!(models.len());
            stats["modes"] = json!(if provider == "gemini_web" { &GEMINI_MODES[..] } else { &[] });
            stats["efforts"] = json!(if provider == "dot" { &DOT_LEGACY_EFFORTS[..] } else { &[] });
            if provider == "gemini_web" {
                stats["mode_efforts"] = json!({"task": []});
            }
            if provider == "dot" {
                stats["model_efforts"] = json!({
                    "gpt-6.2-astra": DOT_62_EFFORTS,
                    "gpt-6.2-sol": DOT_62_EFFORTS,
                });
            }
        }
        if include_usage {
            response["usage"] = super::collect::usage_totals(tx)?;
        }
        for runner in pool.runners_view() {
            if !append(&mut response, "runners", runner) { break; }
        }
        response["runners_truncated"] = json!(response["runners"].as_array().map_or(0, Vec::len) < pool.runners.len());
        if include_slots {
            response["slots"] = json!([]);
            let at = pool.time;
            let subscriptions = &pool.subscriptions;
            pool.accounts.sort_by_key(|account| {
                let slot = account["principal_id"].as_str().unwrap_or_default();
                let live = subscriptions
                    .get(slot)
                    .is_some_and(|sub| sub["live"] == true);
                let no_sub = account["provider"] == "dot" && !live;
                (
                    !no_sub,
                    doorbell::avoid_until(account) <= at,
                    !doorbell::recommended(account, at),
                )
            });
            for account in pool.observed_accounts(tx) {
                if !append(&mut response, "slots", account?) { break; }
            }
            response["slots_truncated"] = json!(response["slots"].as_array().map_or(0, Vec::len) < pool.accounts.len());
        }
        Ok(response)
    })
}

fn append(response: &mut Value, key: &str, value: Value) -> bool {
    if let Some(items) = response[key].as_array_mut() {
        items.push(value);
    }
    if size(response) > DEFAULT_BYTES.saturating_sub(128) {
        if let Some(items) = response[key].as_array_mut() {
            items.pop();
        }
        return false;
    }
    true
}
