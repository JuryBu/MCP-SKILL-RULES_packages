import type { NormalizedUsage } from '../accounting/usage.js';
import type { ProviderProfile } from '../providers/types.js';

export const OFFICIAL_PRICING_UNIT_TOKENS = 1_000_000 as const;
export const OFFICIAL_PRICING_REVIEWED_AT = '2026-12-14T14:28:00.000Z';
export const OFFICIAL_PRICING_EXPIRES_AT = '2027-06-14T14:28:00.000Z';
export const DEEPSEEK_PEAK_WINDOW_LABEL = 'UTC+8 Mon-Fri 09:00-12:00, 14:00-18:00 (excl. CN holidays)';

export type OfficialReferenceCurrency = 'CNY' | 'USD';

export interface OfficialTokenRates {
    cacheHit: number;
    cacheMiss: number;
    output: number;
}

export interface OfficialCurrencyRates {
    peak: OfficialTokenRates;
    offPeak: OfficialTokenRates;
}

export interface OfficialReferencePricing {
    provider: 'deepseek';
    modelId: string;
    canonicalModelId: string;
    reviewedAt: string;
    expiresAt: string;
    unitTokens: typeof OFFICIAL_PRICING_UNIT_TOKENS;
    peakWindow: string;
    sourceRefs: { CNY: string; USD: string };
    currencies: {
        CNY: OfficialCurrencyRates;
        USD: OfficialCurrencyRates;
    };
}

export interface OfficialReferenceChargeInput {
    attemptId?: string;
    modelId: string | null;
    baseUrl?: string | null;
    protocol?: string | null;
    routePolicyKind?: string | null;
    recordedAt?: string | null;
    usage: NormalizedUsage;
}

export interface OfficialReferenceEstimateInput {
    profile?: (Pick<ProviderProfile, 'baseUrl'> & { routePolicy?: Pick<ProviderProfile['routePolicy'], 'kind'> }) | null;
    preferredCurrency?: OfficialReferenceCurrency;
    charges: readonly OfficialReferenceChargeInput[];
    nowMs?: number;
}

export interface OfficialReferenceEstimate {
    currency: OfficialReferenceCurrency;
    amountMicros: number;
    source: 'official_pricing_reference';
    sourceRef: string;
    coveredRequests: number;
    skippedRequests: number;
    peakRequests: number;
    offPeakRequests: number;
    models: string[];
    note: string;
}

const DEEPSEEK_SOURCE_REFS: Readonly<{ CNY: string; USD: string }> = Object.freeze({
    CNY: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing',
    USD: 'https://api-docs.deepseek.com/quick_start/pricing',
});

const FLASH_RATES: Readonly<{ CNY: OfficialCurrencyRates; USD: OfficialCurrencyRates }> = Object.freeze({
    CNY: Object.freeze({
        peak: Object.freeze({ cacheHit: 40_000, cacheMiss: 2_000_000, output: 8_000_000 }),
        offPeak: Object.freeze({ cacheHit: 20_000, cacheMiss: 1_000_000, output: 4_000_000 }),
    }),
    USD: Object.freeze({
        peak: Object.freeze({ cacheHit: 6_000, cacheMiss: 300_000, output: 1_200_000 }),
        offPeak: Object.freeze({ cacheHit: 3_000, cacheMiss: 150_000, output: 600_000 }),
    }),
});

const V4_PRO_RATES: Readonly<{ CNY: OfficialCurrencyRates; USD: OfficialCurrencyRates }> = Object.freeze({
    CNY: Object.freeze({
        peak: Object.freeze({ cacheHit: 300_000, cacheMiss: 9_000_000, output: 27_000_000 }),
        offPeak: Object.freeze({ cacheHit: 150_000, cacheMiss: 4_500_000, output: 13_500_000 }),
    }),
    USD: Object.freeze({
        peak: Object.freeze({ cacheHit: 44_000, cacheMiss: 1_320_000, output: 3_960_000 }),
        offPeak: Object.freeze({ cacheHit: 22_000, cacheMiss: 660_000, output: 1_980_000 }),
    }),
});

const DEEPSEEK_MODELS: Readonly<Record<string, { canonicalModelId: string; currencies: Readonly<{ CNY: OfficialCurrencyRates; USD: OfficialCurrencyRates }> }>> = Object.freeze({
    'deepseek-flash': { canonicalModelId: 'deepseek-flash', currencies: FLASH_RATES },
    'deepseek-v4-flash': { canonicalModelId: 'deepseek-flash', currencies: FLASH_RATES },
    'deepseek-v4-flash-vision-exp': { canonicalModelId: 'deepseek-flash', currencies: FLASH_RATES },
    'deepseek-v4-pro': { canonicalModelId: 'deepseek-v4-pro', currencies: V4_PRO_RATES },
});

const REVIEWED_EXPIRES_MS = Date.parse(OFFICIAL_PRICING_EXPIRES_AT);
const UTC_PLUS_8_MS = 8 * 60 * 60 * 1000;
const DISQUALIFYING_USAGE_ISSUES = new Set([
    'cache_read_exceeds_input',
    'input_bucket_mismatch',
    'partial_stream_usage',
    'progrok_total_token_bucket_mismatch',
]);

function isNonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function cloneCurrencies(currencies: Readonly<{ CNY: OfficialCurrencyRates; USD: OfficialCurrencyRates }>): {
    CNY: OfficialCurrencyRates;
    USD: OfficialCurrencyRates;
} {
    return {
        CNY: { peak: { ...currencies.CNY.peak }, offPeak: { ...currencies.CNY.offPeak } },
        USD: { peak: { ...currencies.USD.peak }, offPeak: { ...currencies.USD.offPeak } },
    };
}

function officialDeepSeekPathname(baseUrl: string): '' | '/v1' | '/anthropic' | null {
    if (typeof baseUrl !== 'string' || !baseUrl) return null;
    let parsed: URL;
    try { parsed = new URL(baseUrl); } catch { return null; }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.deepseek.com'
        || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) {
        return null;
    }
    const pathname = parsed.pathname.replace(/\/+$/, '');
    if (pathname === '' || pathname === '/v1' || pathname === '/anthropic') return pathname;
    return null;
}

export function isOfficialDeepSeekEndpoint(baseUrl: string): boolean {
    return officialDeepSeekPathname(baseUrl) !== null;
}

export function isOfficialDeepSeekEndpointForProtocol(baseUrl: string, protocol: string | null | undefined): boolean {
    const pathname = officialDeepSeekPathname(baseUrl);
    if (pathname === null) return false;
    if (pathname === '/anthropic') return protocol === 'anthropic';
    return protocol === 'compatible_chat';
}

export function isDeepSeekPeakWindow(timestampMs: number): boolean {
    if (!Number.isFinite(timestampMs)) return true;
    const beijing = new Date(timestampMs + UTC_PLUS_8_MS);
    if (!Number.isFinite(beijing.getTime())) return true;
    const day = beijing.getUTCDay();
    if (day < 1 || day > 5) return false;
    const hour = beijing.getUTCHours();
    return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

export function getOfficialReferencePricing(
    profile: (Pick<ProviderProfile, 'baseUrl'> & { protocol?: string; routePolicy?: Pick<ProviderProfile['routePolicy'], 'kind'> }) | null | undefined,
    modelId: string | null | undefined,
    nowMs = Date.now(),
): OfficialReferencePricing | null {
    if (!profile || typeof modelId !== 'string' || !modelId) return null;
    if (profile.routePolicy && profile.routePolicy.kind !== 'direct') return null;
    const matched = typeof profile.protocol === 'string'
        ? isOfficialDeepSeekEndpointForProtocol(profile.baseUrl, profile.protocol)
        : isOfficialDeepSeekEndpoint(profile.baseUrl);
    if (!matched) return null;
    if (!Number.isFinite(nowMs) || nowMs >= REVIEWED_EXPIRES_MS) return null;
    const entry = Object.hasOwn(DEEPSEEK_MODELS, modelId) ? DEEPSEEK_MODELS[modelId] : undefined;
    if (!entry) return null;
    return {
        provider: 'deepseek',
        modelId,
        canonicalModelId: entry.canonicalModelId,
        reviewedAt: OFFICIAL_PRICING_REVIEWED_AT,
        expiresAt: OFFICIAL_PRICING_EXPIRES_AT,
        unitTokens: OFFICIAL_PRICING_UNIT_TOKENS,
        peakWindow: DEEPSEEK_PEAK_WINDOW_LABEL,
        sourceRefs: { ...DEEPSEEK_SOURCE_REFS },
        currencies: cloneCurrencies(entry.currencies),
    };
}

export function estimateUnknownChargesWithOfficialReference(input: OfficialReferenceEstimateInput): OfficialReferenceEstimate | null {
    const { profile, charges } = input;
    const nowMs = input.nowMs ?? Date.now();
    if (!Array.isArray(charges) || charges.length === 0) return null;
    if (!Number.isFinite(nowMs) || nowMs >= REVIEWED_EXPIRES_MS) return null;
    const currency: OfficialReferenceCurrency = input.preferredCurrency === 'USD' ? 'USD' : 'CNY';

    let amountMicros = 0;
    let coveredRequests = 0;
    let skippedRequests = 0;
    let peakRequests = 0;
    let offPeakRequests = 0;
    const models = new Set<string>();

    for (const charge of charges) {
        if (typeof charge.baseUrl !== 'string' || !charge.baseUrl
            || !isOfficialDeepSeekEndpointForProtocol(charge.baseUrl, charge.protocol)) {
            skippedRequests++;
            continue;
        }
        if (charge.routePolicyKind !== undefined && charge.routePolicyKind !== null) {
            if (charge.routePolicyKind !== 'direct') {
                skippedRequests++;
                continue;
            }
        } else if (profile?.routePolicy?.kind !== 'direct') {
            skippedRequests++;
            continue;
        }
        const pricing = getOfficialReferencePricing(
            { baseUrl: charge.baseUrl, routePolicy: { kind: 'direct' } },
            charge.modelId,
            nowMs,
        );
        const usage = charge.usage;
        if (!pricing || !usage || !isNonNegativeSafeInteger(usage.inputTokens) || !isNonNegativeSafeInteger(usage.outputTokens)) {
            skippedRequests++;
            continue;
        }
        if (Array.isArray(usage.issues) && usage.issues.some((issue: unknown) => typeof issue === 'string' && DISQUALIFYING_USAGE_ISSUES.has(issue))) {
            skippedRequests++;
            continue;
        }
        if (usage.cacheReadTokens !== null && usage.cacheReadTokens !== undefined && !isNonNegativeSafeInteger(usage.cacheReadTokens)) {
            skippedRequests++;
            continue;
        }
        if (usage.inputUncachedTokens !== null && usage.inputUncachedTokens !== undefined && !isNonNegativeSafeInteger(usage.inputUncachedTokens)) {
            skippedRequests++;
            continue;
        }
        if (usage.outputIncludesReasoning === false && usage.reasoningTokens !== null && usage.reasoningTokens !== undefined
            && !isNonNegativeSafeInteger(usage.reasoningTokens)) {
            skippedRequests++;
            continue;
        }
        const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
        if (usage.inputIncludesCache && cacheRead > usage.inputTokens) {
            skippedRequests++;
            continue;
        }
        const uncached = usage.inputUncachedTokens
            ?? (usage.inputIncludesCache ? usage.inputTokens - cacheRead : usage.inputTokens);
        const output = usage.outputTokens + (usage.outputIncludesReasoning === false ? (usage.reasoningTokens ?? 0) : 0);
        if (!isNonNegativeSafeInteger(uncached) || !isNonNegativeSafeInteger(output)) {
            skippedRequests++;
            continue;
        }

        const recordedMs = typeof charge.recordedAt === 'string' ? Date.parse(charge.recordedAt) : NaN;
        const peak = Number.isFinite(recordedMs) ? isDeepSeekPeakWindow(recordedMs) : true;
        const rate = peak ? pricing.currencies[currency].peak : pricing.currencies[currency].offPeak;

        const numerator = BigInt(cacheRead) * BigInt(rate.cacheHit)
            + BigInt(uncached) * BigInt(rate.cacheMiss)
            + BigInt(output) * BigInt(rate.output);
        const chargeMicrosBig = (numerator + 999_999n) / 1_000_000n;
        if (chargeMicrosBig > BigInt(Number.MAX_SAFE_INTEGER)) {
            skippedRequests++;
            continue;
        }
        const chargeMicros = Number(chargeMicrosBig);
        if (!Number.isSafeInteger(amountMicros + chargeMicros)) {
            skippedRequests++;
            continue;
        }

        amountMicros += chargeMicros;
        coveredRequests++;
        if (peak) peakRequests++;
        else offPeakRequests++;
        models.add(pricing.modelId);
    }

    if (coveredRequests === 0) return null;

    const note = `按 DeepSeek 官方公开参考价估算（非已扣；按北京时间工作日峰谷时段估算，不含中国法定节假日调休；覆盖 ${coveredRequests} 次请求，高峰 ${peakRequests} 次、非高峰 ${offPeakRequests} 次${skippedRequests > 0 ? `，另有 ${skippedRequests} 次未计入` : ''}；价格复核于 2026-12-14）`;

    return {
        currency,
        amountMicros,
        source: 'official_pricing_reference',
        sourceRef: DEEPSEEK_SOURCE_REFS[currency],
        coveredRequests,
        skippedRequests,
        peakRequests,
        offPeakRequests,
        models: [...models].sort(),
        note,
    };
}
