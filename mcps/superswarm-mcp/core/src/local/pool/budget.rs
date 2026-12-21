use crate::Tx;
use anyhow::Result;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(crate) const WINDOW_MS: u64 = 86_400_000;
pub(crate) const MIN_BUDGET_SECONDS: u64 = 3_600;
pub(crate) const MAX_BUDGET_SECONDS: u64 = 168 * 3_600;
const SOFT_BRAKE_BP: u64 = 1_500;
const CRITICAL_BP: u64 = 500;
const PRESSURE_SCALE: u128 = 100_000_000_000_000;
const UNBUDGETED_FALLBACK_MS: u128 = 86_400_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct AccountBudget {
    pub(super) cap_ms: u128,
    pub(super) used_ms: u128,
    pub(super) remaining_ms: u128,
    pub(super) remaining_bp: u64,
    pub(super) band: u8,
}

impl AccountBudget {
    pub(super) fn from_usage(cap_sec: u64, used_ms: u128) -> Self {
        let cap_ms = u128::from(cap_sec.max(1)).saturating_mul(1_000);
        let remaining_ms = cap_ms.saturating_sub(used_ms);
        let remaining_bp = ((remaining_ms.saturating_mul(10_000)) / cap_ms).min(10_000) as u64;
        let band = if remaining_ms.saturating_mul(10_000)
            >= cap_ms.saturating_mul(u128::from(SOFT_BRAKE_BP))
        {
            0
        } else if remaining_ms.saturating_mul(10_000)
            >= cap_ms.saturating_mul(u128::from(CRITICAL_BP))
        {
            1
        } else {
            2
        };
        Self {
            cap_ms,
            used_ms,
            remaining_ms,
            remaining_bp,
            band,
        }
    }

    /// 预算分层优先于极危账号软上限：绝不把单塞给 <5% 极危号而跳过还有 hard 空间的健康主力。
    /// tier 0: 健康(>=15%)且未超 soft
    /// tier 1: 软刹车(5..15%)且未超 soft
    /// tier 2: 健康(>=15%)超 soft 但在 hard 内
    /// tier 3: 极危(<5%)未超 soft（仅当全池无健康号可接且软刹车号满 soft 时兜底）
    /// tier 4: 非健康号超 soft（最后防洪兜底）
    pub(super) fn tier(band: u8, over_soft: bool) -> u8 {
        match (band, over_soft) {
            (0, false) => 0,
            (1, false) => 1,
            (0, true) => 2,
            (2, false) => 3,
            _ => 4,
        }
    }

    pub(super) fn pressure(&self, projected_units: u64, weight: u64) -> (u128, u128) {
        let projected = u128::from(projected_units.max(1));
        let weight = u128::from(weight.max(1));
        if self.remaining_ms == 0 {
            return (u128::MAX, self.used_ms.saturating_sub(self.cap_ms));
        }
        let denom = self.remaining_ms.saturating_mul(weight).max(1);
        (projected.saturating_mul(PRESSURE_SCALE) / denom, 0)
    }

    pub(super) fn unbudgeted_pressure(projected_units: u64, weight: u64) -> (u128, u128) {
        let projected = u128::from(projected_units.max(1));
        let denom = UNBUDGETED_FALLBACK_MS
            .saturating_mul(u128::from(weight.max(1)))
            .max(1);
        (projected.saturating_mul(PRESSURE_SCALE) / denom, 0)
    }

    pub(super) fn band_label(self) -> &'static str {
        match self.band {
            0 => "healthy",
            1 => "soft_brake",
            _ => "critical",
        }
    }

    pub(super) fn view(self) -> Value {
        let round1 = |value: f64| (value * 10.0).round() / 10.0;
        json!({
            "cap_h": round1(self.cap_ms as f64 / 3_600_000.0),
            "used_h": round1(self.used_ms as f64 / 3_600_000.0),
            "rem_h": round1(self.remaining_ms as f64 / 3_600_000.0),
            "rem_pct": round1(self.remaining_bp as f64 / 100.0),
            "band": self.band_label(),
        })
    }
}

pub(super) fn configured_seconds(account: &Value) -> Option<u64> {
    account["daily_budget_seconds"]
        .as_u64()
        .filter(|seconds| (MIN_BUDGET_SECONDS..=MAX_BUDGET_SECONDS).contains(seconds))
}

pub(super) fn load_dot_budgets(
    tx: &Tx<'_>,
    accounts: &[Value],
    active_claimed_ms: &BTreeMap<String, u128>,
    now_ms: u64,
) -> Result<BTreeMap<String, AccountBudget>> {
    let mut budgets = BTreeMap::new();
    let since_ms = now_ms.saturating_sub(WINDOW_MS);
    for account in accounts {
        if account["provider"] != "dot" {
            continue;
        }
        let Some(slot) = account["principal_id"]
            .as_str()
            .filter(|slot| !slot.is_empty())
        else {
            continue;
        };
        let Some(cap_sec) = configured_seconds(account) else {
            continue;
        };
        let historical_ms = match crate::notice::slot_digest(tx, "dot", slot)? {
            Some(digest) => {
                crate::ledger::usage::account_window_claimed_ms(tx, &digest, since_ms, now_ms)?
            }
            None => 0,
        };
        let inflight_ms = active_claimed_ms.get(slot).copied().unwrap_or_default();
        budgets.insert(
            slot.to_owned(),
            AccountBudget::from_usage(cap_sec, historical_ms.saturating_add(inflight_ms)),
        );
    }
    Ok(budgets)
}
