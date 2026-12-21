use super::{App, now, pool, uint};
use crate::ident;
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::{collections::BTreeSet, fmt};

#[cfg(test)]
mod tests;

const BATCH_MAX: usize = 20;
const SOFT_CAP: &str = "soft_cap";
const HARD_CAP: &str = "hard_cap";
const WEIGHT: &str = "weight";
const PRIORITY: &str = "priority";
const DAILY_BUDGET_HOURS: &str = "daily_budget_hours";
const DAILY_BUDGET_SECONDS: &str = "daily_budget_seconds";
const DEFAULT_WEIGHT: u64 = 1;
const MAX_WEIGHT: u64 = 100;
const DEFAULT_PRIORITY: i64 = 0;
const PRINCIPAL_ID: &str = "principal_id";
const SLOT_ID: &str = "slot_id";
const PRINCIPAL_IDS: &str = "principal_ids";
const SLOTS: &str = "slots";
const ARGUMENTS: &str = "arguments";
const ACTION_FIELDS: [&str; 10] = [
    "action",
    PRINCIPAL_ID,
    SLOT_ID,
    PRINCIPAL_IDS,
    SLOTS,
    SOFT_CAP,
    HARD_CAP,
    WEIGHT,
    PRIORITY,
    DAILY_BUDGET_HOURS,
];

#[derive(Clone, Copy, Debug)]
enum Problem {
    Arguments,
    UnknownField,
    MissingTarget,
    ConflictingTargets,
    ConflictingAliases,
    InvalidId,
    InvalidArray,
    BatchLength,
    DuplicateId,
    UnknownAccount,
    MissingSettings,
    MissingStoredCap,
    InvalidCap,
    HardRange,
    SoftRange,
    Weight,
    Priority,
    Budget,
    BudgetProvider,
}

impl Problem {
    fn detail(self) -> (&'static str, &'static str) {
        match self {
            Self::Arguments => ("参数必须是对象", "请传入 set_slot_caps 的参数对象。"),
            Self::UnknownField => (
                "含有此操作不支持的字段",
                "只使用 action、principal_id、slot_id、principal_ids、slots、soft_cap、hard_cap、weight、priority、daily_budget_hours。",
            ),
            Self::MissingTarget => (
                "缺少要调整的账号标识",
                "单个账号请传 principal_id（兼容 slot_id），批量请传 principal_ids（兼容 slots）。",
            ),
            Self::ConflictingTargets => (
                "单号与批量选择不能混用，两个批量字段也不能并用",
                "只传一组账号标识：单号 principal_id 或批量 principal_ids。",
            ),
            Self::ConflictingAliases => (
                "slot_id 与 principal_id 不一致",
                "请只保留 principal_id，或让两个字段使用同一个已登记账号标识。",
            ),
            Self::InvalidId => (
                "账号标识格式不合法",
                "请填写已登记的账号标识：1 至 96 个 ASCII 字母、数字、下划线或连字符。",
            ),
            Self::InvalidArray => ("必须是账号标识数组", "请传入包含 1 至 20 项的数组。"),
            Self::BatchLength => ("批量账号数量超出范围", "请让每个批次包含 1 至 20 项。"),
            Self::DuplicateId => ("批次中重复指定了同一账号", "请移除这个下标的重复项。"),
            Self::UnknownAccount => (
                "未找到已登记的账号",
                "请用 pool_manage 的 list_accounts 核对已登记的账号标识，修正后再提交。",
            ),
            Self::MissingSettings => (
                "缺少容量或分流设置",
                "请至少提供 soft_cap、hard_cap、weight、priority、daily_budget_hours 中的一项。",
            ),
            Self::MissingStoredCap => (
                "账号缺少有效的已存容量",
                "请先补齐对应容量，再仅调整权重或优先级。",
            ),
            Self::InvalidCap => ("容量必须是非负整数", "请传整数，不要传字符串或小数。"),
            Self::HardRange => ("硬上限超出允许范围", "请按给出的范围重填 hard_cap。"),
            Self::SoftRange => (
                "软上限超出允许范围",
                "soft_cap 不能超过该账号调整后的 hard_cap，也不能超过当前平台上限。",
            ),
            Self::Weight => ("权重须为范围内的整数", "请按给出的范围重填 weight。"),
            Self::Priority => (
                "优先级须为有符号 64 位整数",
                "请填写整数，不要传字符串或小数；可用负数。",
            ),
            Self::Budget => (
                "24 小时预算上限须为 0（清除）或 1 至 168 小时内的有限数值",
                "请传 0 清除预算，或传 1 至 168 之间的数值（如 28、13.5、11.8）。",
            ),
            Self::BudgetProvider => (
                "仅 dot 平台账号支持设置 24 小时线程时预算",
                "请仅对 dot 槽位设置 daily_budget_hours（传 0 可清除）。",
            ),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct CapsError {
    field: &'static str,
    index: Option<usize>,
    bounds: Option<(u64, u64)>,
    problem: Problem,
}

impl CapsError {
    fn new(field: &'static str, problem: Problem) -> Self {
        Self {
            field,
            index: None,
            bounds: None,
            problem,
        }
    }

    fn at(mut self, index: Option<usize>) -> Self {
        self.index = index;
        self
    }

    fn bounded(mut self, min: u64, max: u64) -> Self {
        self.bounds = Some((min, max));
        self
    }

    fn code(self) -> &'static str {
        match self.problem {
            Problem::UnknownAccount => "ACCOUNT_NOT_FOUND",
            _ => "INVALID_ARGUMENT",
        }
    }

    fn message(self) -> String {
        let (detail, _) = self.problem.detail();
        let mut position = self.field.to_owned();
        if let Some(index) = self.index {
            position = if matches!(self.field, HARD_CAP | SOFT_CAP) {
                format!("{position}（目标数组下标 {index}）")
            } else {
                format!("{position}[{index}]")
            };
        }
        match self.bounds {
            Some((min, max)) => format!("{position}：{detail}（{min}–{max}）"),
            None => format!("{position}：{detail}"),
        }
    }

    fn as_json(self) -> Value {
        let (_, suggested_action) = self.problem.detail();
        let mut result = json!({
            "code": self.code(),
            "message": self.message(),
            "field": self.field,
            "suggested_action": suggested_action,
            "retryable": false,
        });
        if let Some(index) = self.index {
            result["index"] = json!(index);
        }
        if let Some((min, max)) = self.bounds {
            result["min"] = json!(min);
            result["max"] = json!(max);
        }
        result
    }
}

impl fmt::Display for CapsError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{} {}", self.code(), self.message())
    }
}

impl std::error::Error for CapsError {}

pub(super) fn error_value(error: &anyhow::Error) -> Option<Value> {
    error
        .downcast_ref::<CapsError>()
        .map(|typed| typed.as_json())
}

struct Targets<'request> {
    ids: Vec<&'request str>,
    field: &'static str,
    batch: bool,
}

fn id<'request>(
    value: &'request Value,
    field: &'static str,
    index: Option<usize>,
) -> Result<&'request str, CapsError> {
    value
        .as_str()
        .filter(|id| ident(id))
        .ok_or_else(|| CapsError::new(field, Problem::InvalidId).at(index))
}

fn targets(args: &Value) -> Result<Targets<'_>, CapsError> {
    let principal = &args[PRINCIPAL_ID];
    let slot = &args[SLOT_ID];
    let batch = match (args.get(PRINCIPAL_IDS), args.get(SLOTS)) {
        (Some(_), Some(_)) => return Err(CapsError::new(SLOTS, Problem::ConflictingTargets)),
        (Some(list), None) => Some((PRINCIPAL_IDS, list)),
        (None, Some(list)) => Some((SLOTS, list)),
        (None, None) => None,
    };
    if let Some((field, list)) = batch {
        if !principal.is_null() || !slot.is_null() {
            return Err(CapsError::new(field, Problem::ConflictingTargets));
        }
        let list = list
            .as_array()
            .ok_or_else(|| CapsError::new(field, Problem::InvalidArray))?;
        if !(1..=BATCH_MAX).contains(&list.len()) {
            return Err(CapsError::new(field, Problem::BatchLength).bounded(1, BATCH_MAX as u64));
        }
        let mut seen = BTreeSet::new();
        let mut ids = Vec::with_capacity(list.len());
        for (index, value) in list.iter().enumerate() {
            let target = id(value, field, Some(index))?;
            if !seen.insert(target) {
                return Err(CapsError::new(field, Problem::DuplicateId).at(Some(index)));
            }
            ids.push(target);
        }
        return Ok(Targets {
            ids,
            field,
            batch: true,
        });
    }
    let (target, field) = match (principal.is_null(), slot.is_null()) {
        (true, true) => return Err(CapsError::new(PRINCIPAL_ID, Problem::MissingTarget)),
        (true, false) => (id(slot, SLOT_ID, None)?, SLOT_ID),
        (false, true) => (id(principal, PRINCIPAL_ID, None)?, PRINCIPAL_ID),
        (false, false) => {
            let principal = id(principal, PRINCIPAL_ID, None)?;
            if principal != id(slot, SLOT_ID, None)? {
                return Err(CapsError::new(SLOT_ID, Problem::ConflictingAliases));
            }
            (principal, PRINCIPAL_ID)
        }
    };
    Ok(Targets {
        ids: vec![target],
        field,
        batch: false,
    })
}

pub(super) fn target_ids(args: &Value) -> Result<Vec<&str>> {
    Ok(targets(args)?.ids)
}

fn requested_cap(args: &Value, field: &'static str) -> Result<Option<u64>, CapsError> {
    match &args[field] {
        Value::Null => Ok(None),
        value => value
            .as_u64()
            .map(Some)
            .ok_or_else(|| CapsError::new(field, Problem::InvalidCap)),
    }
}

fn requested_weight(args: &Value) -> Result<Option<u64>, CapsError> {
    match &args[WEIGHT] {
        Value::Null => Ok(None),
        value => value
            .as_u64()
            .filter(|weight| (1..=MAX_WEIGHT).contains(weight))
            .map(Some)
            .ok_or_else(|| CapsError::new(WEIGHT, Problem::Weight).bounded(1, MAX_WEIGHT)),
    }
}

fn requested_priority(args: &Value) -> Result<Option<i64>, CapsError> {
    match &args[PRIORITY] {
        Value::Null => Ok(None),
        value => value
            .as_i64()
            .map(Some)
            .ok_or_else(|| CapsError::new(PRIORITY, Problem::Priority)),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum BudgetUpdate {
    Clear,
    Set(u64),
}

fn requested_budget(args: &Value) -> Result<Option<BudgetUpdate>, CapsError> {
    match &args[DAILY_BUDGET_HOURS] {
        Value::Null => Ok(None),
        value => {
            let hours = value
                .as_f64()
                .filter(|hours| hours.is_finite())
                .ok_or_else(|| CapsError::new(DAILY_BUDGET_HOURS, Problem::Budget))?;
            if hours == 0.0 {
                return Ok(Some(BudgetUpdate::Clear));
            }
            if !(1.0..=168.0).contains(&hours) {
                return Err(CapsError::new(DAILY_BUDGET_HOURS, Problem::Budget).bounded(1, 168));
            }
            let seconds = (hours * 3600.0).round() as u64;
            if !(pool::budget::MIN_BUDGET_SECONDS..=pool::budget::MAX_BUDGET_SECONDS)
                .contains(&seconds)
            {
                return Err(CapsError::new(DAILY_BUDGET_HOURS, Problem::Budget).bounded(1, 168));
            }
            Ok(Some(BudgetUpdate::Set(seconds)))
        }
    }
}

pub(super) fn initial_budget(args: &Value, provider: &str) -> Result<Option<u64>> {
    match requested_budget(args)? {
        None | Some(BudgetUpdate::Clear) => Ok(None),
        Some(BudgetUpdate::Set(seconds)) => {
            if provider != "dot" {
                return Err(CapsError::new(DAILY_BUDGET_HOURS, Problem::BudgetProvider).into());
            }
            Ok(Some(seconds))
        }
    }
}

pub(super) fn initial_scheduling(args: &Value) -> Result<(u64, i64)> {
    Ok((
        requested_weight(args)?.unwrap_or(DEFAULT_WEIGHT),
        requested_priority(args)?.unwrap_or(DEFAULT_PRIORITY),
    ))
}

pub(super) fn has_work_scope(scopes: &Value) -> bool {
    scopes
        .as_array()
        .is_some_and(|scopes| scopes.iter().any(|scope| scope == "work"))
}

pub(super) fn schedule_open(account: &Value, time: u64) -> bool {
    account["enabled"] == true
        && has_work_scope(&account["scopes"])
        && account[HARD_CAP].as_u64() != Some(0)
        && account["cooldown_until"].as_u64().unwrap_or_default() <= time
}

pub(super) fn reset_stride(account: &mut Value) {
    if let Some(fields) = account.as_object_mut() {
        fields.remove("stride_pass");
    }
}

fn resolve_caps(
    config: &Value,
    provider: &str,
    previous: Option<&Value>,
    requested: impl Fn(&'static str, u64) -> Result<Option<u64>>,
) -> Result<(u64, u64)> {
    let (default_soft, default_hard) = pool::cap_defaults(provider);
    let platform_limit = if provider == "dot" {
        64
    } else {
        pool::gemini_cap_limit(config)
    };
    let hard = requested(HARD_CAP, platform_limit)?
        .or_else(|| previous.and_then(|record| record[HARD_CAP].as_u64()))
        .unwrap_or(default_hard);
    let soft = requested(SOFT_CAP, hard.min(platform_limit))?
        .or_else(|| previous.and_then(|record| record[SOFT_CAP].as_u64()))
        .unwrap_or(default_soft)
        .min(hard);
    Ok((soft, hard))
}

pub(super) fn initial_caps(config: &Value, args: &Value, provider: &str) -> Result<(u64, u64)> {
    resolve_caps(config, provider, None, |field, max| {
        if args[field].is_null() {
            Ok(None)
        } else {
            uint(args, field, 0, 0, max).map(Some)
        }
    })
}

pub(super) fn set_slot_caps(app: &App, args: &Value) -> Result<Value> {
    let fields = args
        .as_object()
        .ok_or_else(|| CapsError::new(ARGUMENTS, Problem::Arguments))?;
    if fields
        .keys()
        .any(|field| !ACTION_FIELDS.contains(&field.as_str()))
    {
        return Err(CapsError::new(ARGUMENTS, Problem::UnknownField).into());
    }
    let targets = targets(args)?;
    let hard = requested_cap(args, HARD_CAP)?;
    let soft = requested_cap(args, SOFT_CAP)?;
    let weight = requested_weight(args)?;
    let priority = requested_priority(args)?;
    let budget = requested_budget(args)?;
    let changes_caps = hard.is_some() || soft.is_some();
    if !changes_caps && weight.is_none() && priority.is_none() && budget.is_none() {
        return Err(CapsError::new(SOFT_CAP, Problem::MissingSettings).into());
    }
    app.write(|tx| {
        let time = now();
        let mut changes = Vec::with_capacity(targets.ids.len());
        for (index, target) in targets.ids.iter().copied().enumerate() {
            let index = targets.batch.then_some(index);
            let key = format!("acct:{target}");
            let mut account = tx
                .get(&key)?
                .ok_or_else(|| CapsError::new(targets.field, Problem::UnknownAccount).at(index))?;
            let provider = account["provider"]
                .as_str()
                .filter(|provider| pool::PROVIDERS.contains(provider))
                .ok_or_else(|| anyhow!("INTERNAL_ERROR 容量记录缺少受支持的执行方"))?;
            let was_open = schedule_open(&account, time);
            let (soft, hard) = if changes_caps {
                resolve_caps(&app.config, provider, Some(&account), |field, max| {
                    let (value, problem) = if field == HARD_CAP {
                        (hard, Problem::HardRange)
                    } else {
                        (soft, Problem::SoftRange)
                    };
                    if value.is_some_and(|value| value > max) {
                        return Err(CapsError::new(field, problem)
                            .at(index)
                            .bounded(0, max)
                            .into());
                    }
                    Ok(value)
                })?
            } else {
                let stored_cap = |field: &'static str| {
                    account[field]
                        .as_u64()
                        .ok_or_else(|| CapsError::new(field, Problem::MissingStoredCap).at(index))
                };
                (stored_cap(SOFT_CAP)?, stored_cap(HARD_CAP)?)
            };
            let changed_weight = weight.is_some_and(|weight| {
                account[WEIGHT]
                    .as_u64()
                    .filter(|value| (1..=MAX_WEIGHT).contains(value))
                    .unwrap_or(DEFAULT_WEIGHT)
                    != weight
            });
            let changed_priority = priority.is_some_and(|priority| {
                account[PRIORITY].as_i64().unwrap_or(DEFAULT_PRIORITY) != priority
            });
            if matches!(budget, Some(BudgetUpdate::Set(_))) && provider != "dot" {
                return Err(CapsError::new(DAILY_BUDGET_HOURS, Problem::BudgetProvider)
                    .at(index)
                    .into());
            }
            let mut row = json!({"principal_id": target, "soft_cap": soft, "hard_cap": hard});
            if changes_caps {
                account[SOFT_CAP] = json!(soft);
                account[HARD_CAP] = json!(hard);
            }
            if let Some(weight) = weight {
                account[WEIGHT] = json!(weight);
                row[WEIGHT] = json!(weight);
            }
            if let Some(priority) = priority {
                account[PRIORITY] = json!(priority);
                row[PRIORITY] = json!(priority);
            }
            if let Some(update) = budget {
                match update {
                    BudgetUpdate::Clear => {
                        if let Some(fields) = account.as_object_mut() {
                            fields.remove(DAILY_BUDGET_SECONDS);
                        }
                        row[DAILY_BUDGET_HOURS] = Value::Null;
                    }
                    BudgetUpdate::Set(seconds) => {
                        account[DAILY_BUDGET_SECONDS] = json!(seconds);
                        row[DAILY_BUDGET_HOURS] = json!(((seconds as f64 / 360.0).round()) / 10.0);
                    }
                }
            }
            if changed_weight || changed_priority || (!was_open && schedule_open(&account, time)) {
                reset_stride(&mut account);
            }
            changes.push((key, account, row));
        }

        let mut updated = Vec::with_capacity(changes.len());
        for (key, account, mut row) in changes {
            tx.put(&key, &account)?;
            if !targets.batch {
                row["ok"] = json!(true);
                return Ok(row);
            }
            updated.push(row);
        }
        Ok(json!({"ok": true, "updated": updated}))
    })
}
