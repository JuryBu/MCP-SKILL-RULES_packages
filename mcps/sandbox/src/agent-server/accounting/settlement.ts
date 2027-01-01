import { AgentFault } from '../protocol.js';
import type { JsonValue } from '../protocol.js';
import type { ProviderAttempt, NormalizedResponse } from '../providers/types.js';
import type { AccountingCommand, PostResponseUpperBound } from './budget-ledger.js';
import { estimateReportedUsageUpperBound, priceUsage, tokenCount } from './usage.js';
import type { UsagePricingContext } from './usage.js';
import type { RequestSnapshot } from '../providers/types.js';
import { imagePriceVersion } from '../models/google-image-rate.js';
import { isOpenAIImagePrice } from '../models/openai-image-rate.js';
import { imageCharge } from './google-image-usage.js';
import { hasResponsesImageGeneration, isOpenAIImagesEndpoint, openAIImageCharge, openAIImageToolCharge } from './openai-image-usage.js';

const responsesImageArtifactProblems = new Set(['E_IMAGE_OUTPUT_INCOMPLETE', 'E_IMAGE_OUTPUT_ITEM', 'E_IMAGE_OUTPUT_CONFLICT', 'E_IMAGE_OUTPUT_FORMAT',
    'E_MEDIA_INVALID', 'MEDIA_PAYLOAD_MISSING', 'MEDIA_CONTENT_LIMIT', 'MEDIA_MIME_UNSUPPORTED', 'MEDIA_MIME_MISMATCH']);

export function postResponseUpperBoundForResponse(input: {
    attempt: ProviderAttempt; response: NormalizedResponse; usageRevision: number;
}): PostResponseUpperBound | null {
    const { attempt, response } = input;
    const snapshot = attempt.snapshot;
    const price = snapshot.pricingSnapshot;
    if (response.attemptId !== attempt.attemptId || !response.complete || response.problems.length
        || snapshot.profile.protocol !== 'gemini' || snapshot.profile.routePolicy.kind !== 'direct'
        || !price || price.priceVersion !== snapshot.priceVersion) return null;
    try {
        const endpoint = new URL(snapshot.endpoint);
        if (endpoint.protocol !== 'https:' || endpoint.hostname !== 'generativelanguage.googleapis.com'
            || (endpoint.port !== '' && endpoint.port !== '443') || endpoint.username || endpoint.password) return null;
        const body = JSON.parse(snapshot.body) as { generationConfig?: { maxOutputTokens?: unknown }; tools?: Array<Record<string, unknown>> };
        const maximum = tokenCount(body.generationConfig?.maxOutputTokens);
        if (!maximum || (body.tools && (!Array.isArray(body.tools)
            || body.tools.some(tool => !tool || typeof tool !== 'object' || Object.keys(tool).some(name => name !== 'functionDeclarations'))))) return null;
        const bound = estimateReportedUsageUpperBound({ usage: response.usage, price, maxOutputTokens: maximum, now: Date.parse(snapshot.frozenAt) });
        return bound ? { ...bound, currency: price.currency, source: 'frozen_price_usage', sourceRef: price.sourceRef,
            priceVersion: price.priceVersion, usageRevision: input.usageRevision } : null;
    } catch { return null; }
}

export function pricingContextForSnapshot(snapshot: RequestSnapshot): UsagePricingContext {
    if (snapshot.profile.protocol !== 'gemini' || snapshot.modelId !== 'gemini-2.5-flash'
        || snapshot.profile.routePolicy.kind !== 'direct') return {};
    try {
        const endpoint = new URL(snapshot.endpoint);
        const body = JSON.parse(snapshot.body) as { generationConfig?: { thinkingConfig?: { thinkingBudget?: unknown } } };
        if (endpoint.protocol !== 'https:' || endpoint.hostname !== 'generativelanguage.googleapis.com'
            || (endpoint.port !== '' && endpoint.port !== '443') || endpoint.username || endpoint.password
            || body.generationConfig?.thinkingConfig?.thinkingBudget !== 0) return {};
        return { reasoningZero: { source: 'frozen_request', snapshotHash: snapshot.snapshotHash,
            parameter: 'generationConfig.thinkingConfig.thinkingBudget', value: 0 } };
    } catch { return {}; }
}

export function settlementForResponse(input: {
    attempt: ProviderAttempt; response: NormalizedResponse; currency: string; usageRevision?: number;
}): Omit<Extract<AccountingCommand, { type: 'settle' }>, 'type'> {
    const { attempt, response } = input;
    if (response.attemptId !== attempt.attemptId) throw new AgentFault('E_ATTEMPT_CONFLICT', '原生响应与费用尝试身份不匹配');
    const price = attempt.snapshot.pricingSnapshot ?? attempt.snapshot.price;
    if (price && price.priceVersion !== attempt.snapshot.priceVersion) throw new AgentFault('E_PRICE_SCOPE', '结算价格与原请求冻结版本不一致');
    if (price && input.currency !== 'XXX' && price.currency !== input.currency) throw new AgentFault('E_CURRENCY_MISMATCH', '冻结价格与根预算币种不同');
    const openAIImage = isOpenAIImagesEndpoint(attempt.snapshot) || !!price && isOpenAIImagePrice(price);
    const reportedCurrency = response.usage.providerCostCurrency;
    const reportedCost = openAIImage ? null : tokenCount(response.usage.providerCostMicros);
    const nativeCurrency = reportedCost !== null && typeof reportedCurrency === 'string'
        && /^[A-Z]{3}$/.test(reportedCurrency) && reportedCurrency !== 'XXX' ? reportedCurrency : null;
    const currency = input.currency === 'XXX' ? nativeCurrency ?? price?.currency ?? attempt.snapshot.imageToolPricing?.currency ?? input.currency : input.currency;
    const separateImageCharge = !openAIImage && response.complete && attempt.snapshot.profile.protocol === 'openai_responses'
        && hasResponsesImageGeneration(response);
    const settlementKnown = response.complete && response.problems.every(problem => separateImageCharge && responsesImageArtifactProblems.has(problem));
    const context = pricingContextForSnapshot(attempt.snapshot);
    const standardImage = price?.priceVersion === imagePriceVersion;
    const calculation = price && settlementKnown ? (openAIImage ? openAIImageCharge(attempt.snapshot, response, price)
        : standardImage ? imageCharge(attempt.snapshot, response, price)
        : priceUsage(response.usage, price, Date.parse(attempt.snapshot.frozenAt), context)) : null;
    const estimate = calculation?.kind === 'conservative_estimate' ? null : calculation;
    const conservativeEstimate = calculation?.kind === 'conservative_estimate' ? calculation
        : !standardImage && !openAIImage && price && settlementKnown && estimate?.amountMicros === null
            ? priceUsage(response.usage, price, Date.parse(attempt.snapshot.frozenAt), { ...context, inputCachePolicy: 'conservative_upper_bound' }) : null;
    const nativeCost = nativeCurrency === currency ? reportedCost : null;
    const amountMicros = settlementKnown ? nativeCost ?? estimate?.amountMicros ?? null : null;
    const imageCost = separateImageCharge ? openAIImageToolCharge(attempt.snapshot, response) : null;
    const imageAmount = imageCost?.kind === 'calculated' && imageCost.currency === currency ? imageCost.amountMicros : null;
    const postResponseUpperBound = amountMicros === null && !openAIImage && !separateImageCharge && input.currency !== 'XXX'
        ? postResponseUpperBoundForResponse({ attempt, response, usageRevision: input.usageRevision ?? 1 }) : null;
    return { attemptId: attempt.attemptId, usageRevision: input.usageRevision ?? 1,
        providerExecutionId: response.providerResponseId, complete: amountMicros !== null && (!separateImageCharge || imageAmount !== null),
        ...(postResponseUpperBound ? { postResponseUpperBound } : {}),
        charges: [{ component: 'model_usage', amountMicros, currency, kind: nativeCost !== null ? 'provider_reported' : 'calculated',
            usage: { normalized: response.usage, priceVersion: price?.priceVersion ?? null, estimate: estimate ?? null,
                conservativeEstimate: conservativeEstimate?.kind === 'conservative_estimate' ? conservativeEstimate : null } as unknown as JsonValue },
        ...(separateImageCharge ? [{ component: 'image_generation', amountMicros: imageAmount, currency, kind: 'calculated' as const,
            usage: { ...(imageAmount === null ? { reason: 'responses_image_generation_pricing_unknown' } : {}),
                ...(imageCost ? { priceVersion: imageCost.priceVersion, estimate: imageCost } : {}) } as unknown as JsonValue }] : [])] };
}
