import type { BudgetView } from '../accounting/budget-ledger.js';
import { AgentFault } from '../protocol.js';
import type { ProviderProfile } from '../providers/types.js';
import type { PreparedChild } from './contracts.js';

export function bindChildBudget(ledger: BudgetView, plan: PreparedChild, parentProfileId: unknown, maxCostMicros: number | null): PreparedChild {
    const root = ledger.budget;
    if (root.mode === 'metered') {
        if (maxCostMicros !== null) throw new AgentFault('CHILD_BUDGET_REQUIRED', '按实际用量记账时请将子任务 maxCostMicros 设为 null；指定金额上限需要可核价的限额任务');
        if (!plan.quotaScopeId || !plan.profileId || plan.profileId !== parentProfileId || plan.quotaLimitId
            || root.quotaLimitId || ledger.quotaLimit || root.maxCostMicros !== null) {
            throw new AgentFault('CHILD_QUOTA_UNSUPPORTED', '按实际用量计费的子任务须沿用当前 API 配置和原执行账本');
        }
        if (plan.currency && plan.currency !== root.currency) {
            throw new AgentFault('CHILD_CURRENCY_UNSUPPORTED', '子任务币种与原执行账本不同');
        }
        return { ...plan, currency: root.currency, quotaBindingSource: 'metered_parent' };
    }
    if (!plan.currency || !plan.quotaScopeId) throw new AgentFault('MODEL_RULE_UNSUPPORTED',
        '子任务目录须提供所选配置的实际币种和quotaScopeId');
    if (plan.currency !== root.currency || (ledger.quotaLimit && ledger.quotaLimit.currency !== plan.currency)) {
        throw new AgentFault('CHILD_CURRENCY_UNSUPPORTED', '当前子任务仅支持原根相同币种，跨币种需要明确汇率及双账本金额合同',
            { rootCurrency: root.currency, childCurrency: plan.currency });
    }
    const effectiveQuotaLimitId = plan.quotaLimitId ?? root.quotaLimitId ?? null;
    if (!effectiveQuotaLimitId || effectiveQuotaLimitId !== root.quotaLimitId || ledger.quotaLimit?.quotaLimitId !== effectiveQuotaLimitId
        || !ledger.quotaLimit.quotaScopeIds.includes(plan.quotaScopeId)) {
        throw new AgentFault('CHILD_QUOTA_UNSUPPORTED', '当前子任务仅支持同一供应商全局quota；跨quota须在原根和目标quota间原子预留',
            { rootQuotaLimitId: root.quotaLimitId ?? null, childQuotaLimitId: plan.quotaLimitId, childQuotaScopeId: plan.quotaScopeId });
    }
    return { ...plan, quotaLimitId: effectiveQuotaLimitId, quotaBindingSource: plan.quotaLimitId ? 'profile' : 'trusted_root' };
}

export function verifyChildAccount(ledger: BudgetView, plan: PreparedChild, profile: ProviderProfile, compression: boolean): void {
    if (ledger.budget.mode === 'metered') {
        if (plan.quotaBindingSource !== 'metered_parent' || ledger.quotaLimit || ledger.budget.quotaLimitId || profile.quotaLimitId
            || plan.quotaLimitId || !plan.quotaScopeId || profile.quotaScopeId !== plan.quotaScopeId
            || profile.profileId !== plan.profileId || profile.revision !== plan.profileRevision) {
            throw new AgentFault('CHILD_QUOTA_UNSUPPORTED', '子任务执行或整理历史时，API 配置或费用归属发生变化');
        }
    } else if ((profile.quotaLimitId && profile.quotaLimitId !== ledger.budget.quotaLimitId)
        || plan.quotaLimitId !== ledger.budget.quotaLimitId || !ledger.quotaLimit?.quotaScopeIds.includes(profile.quotaScopeId)
        || (!compression && profile.quotaScopeId !== plan.quotaScopeId)) {
        throw new AgentFault('CHILD_QUOTA_UNSUPPORTED', '实际子请求未绑定已冻结且明确覆盖当前账户范围的同一全局quota');
    }
}
