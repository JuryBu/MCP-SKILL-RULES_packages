import { ProviderFault } from '../providers/types.js';
import type { ProviderProfile } from '../providers/types.js';

export interface ProfileSpend {
    amountMicros: number | null;
    dispatchHeldMicros?: number | null;
    dispatchCostCeiling?: { profileId: string; currency: string; amountMicros: number };
    currency: string;
    status: 'known' | 'partial' | 'unknown';
    sourceRef: string;
    observedAt: string;
}

export interface ProfileDispatchDecision {
    allowed: boolean;
    reason: 'allowed' | 'disabled' | 'expired' | 'cost_limit' | 'cost_unresolved';
    expiresAt: string | null;
    scope: 'local_profile_new_dispatch';
}

export function evaluateProfileDispatchPolicy(profile: ProviderProfile, spend?: ProfileSpend, now = Date.now()): ProfileDispatchDecision {
    const policy = profile.dispatchPolicy;
    const result = (reason: ProfileDispatchDecision['reason']): ProfileDispatchDecision => ({ allowed: reason === 'allowed', reason,
        expiresAt: policy?.expiresAt ?? null, scope: 'local_profile_new_dispatch' });
    if (policy?.enabled === false) return result('disabled');
    if (policy?.expiresAt && (!Number.isFinite(Date.parse(policy.expiresAt)) || Date.parse(policy.expiresAt) <= now)) return result('expired');
    const limit = policy?.maxCumulativeCost;
    if (limit) {
        if (!Number.isSafeInteger(limit.amountMicros) || limit.amountMicros < 0 || !/^[A-Z]{3}$/.test(limit.currency)
            || !spend || spend.currency !== limit.currency || !spend.sourceRef
            || !Number.isFinite(Date.parse(spend.observedAt)) || Date.parse(spend.observedAt) > now) return result('cost_unresolved');
        const spent = spend.amountMicros;
        if (spent !== null && (!Number.isSafeInteger(spent) || spent < 0)) return result('cost_unresolved');
        if (spent !== null && spent >= limit.amountMicros) return result('cost_limit');
        if (spend.status !== 'known') {
            const ceiling = spend.dispatchCostCeiling;
            if (!ceiling || ceiling.profileId !== profile.profileId || ceiling.currency !== limit.currency
                || !Number.isSafeInteger(ceiling.amountMicros) || ceiling.amountMicros < (spent ?? 0)) return result('cost_unresolved');
            return result(limit.amountMicros === 0 || ceiling.amountMicros > limit.amountMicros ? 'cost_limit' : 'allowed');
        }
        if (spent === null) return result('cost_unresolved');
        if (spend.dispatchHeldMicros !== undefined) {
            const held = spend.dispatchHeldMicros;
            if (held === null || !Number.isSafeInteger(held) || held < 0) return result('cost_unresolved');
            if (held > limit.amountMicros - spent) return result('cost_limit');
        }
    }
    return result('allowed');
}

export function assertProfileCanSend(profile: ProviderProfile, spend?: ProfileSpend, now = Date.now()): void {
    const decision = evaluateProfileDispatchPolicy(profile, spend, now);
    if (decision.allowed) return;
    const descriptions = { disabled: '此API配置已在本地停止新请求', expired: '此API配置已达到所设到期时间',
        cost_limit: '此API配置已达到所设累计费用', cost_unresolved: '此API配置设置了累计费用停止条件，现有费用仍待核实' };
    const limit = profile.dispatchPolicy?.maxCumulativeCost;
    const error = new ProviderFault(`E_PROFILE_${decision.reason.toUpperCase()}`, descriptions[decision.reason as keyof typeof descriptions], { acceptance: 'not_sent' });
    Object.assign(error.details!, {
        profileId: profile.profileId, expiresAt: decision.expiresAt,
        maxCumulativeCost: limit ? { currency: limit.currency, amountMicros: limit.amountMicros } : null,
        spend: spend ? { amountMicros: spend.amountMicros, currency: spend.currency, status: spend.status,
            sourceRef: spend.sourceRef, observedAt: spend.observedAt } : null,
    });
    throw error;
}
