import type { NormalizedResponse, RequestSnapshot } from '../providers/types.js';
import { objectValue } from '../providers/assemble.js';
import type { JsonObject, JsonValue } from '../protocol.js';
import type { ChargeInput } from './budget-ledger.js';
import { tokenCount } from './usage.js';

export const imageToolUsageDetailFields = ['totalTokens', 'inputTextTokens', 'inputImageTokens',
    'outputTextTokens', 'outputImageTokens', 'cacheReadTextTokens', 'cacheReadImageTokens'] as const;

export function chargePriceForSnapshot(snapshot: RequestSnapshot, component: string) {
    return component === 'image_generation' ? snapshot.imageToolPricing : snapshot.pricingSnapshot ?? snapshot.price;
}

export function imageToolUsageEvidence(response: NormalizedResponse) {
    const usage = objectValue(objectValue(response.raw.json?.tool_usage)?.image_gen);
    const input = objectValue(usage?.input_tokens_details);
    const output = objectValue(usage?.output_tokens_details);
    const cacheDetails = [input, usage].map(source => objectValue(source?.cached_tokens_details));
    const reportedCount = (...values: (JsonValue | undefined)[]) => {
        const reported = values.filter(value => value != null);
        const first = tokenCount(reported[0]);
        return first !== null && reported.every(value => tokenCount(value) === first) ? first : null;
    };
    return {
        inputTokens: tokenCount(usage?.input_tokens), outputTokens: tokenCount(usage?.output_tokens),
        cacheReadTokens: reportedCount(input?.cached_tokens, usage?.cached_tokens), cacheWriteTokens: null, reasoningTokens: null,
        totalTokens: tokenCount(usage?.total_tokens),
        inputTextTokens: tokenCount(input?.text_tokens), inputImageTokens: tokenCount(input?.image_tokens),
        outputTextTokens: tokenCount(output?.text_tokens), outputImageTokens: tokenCount(output?.image_tokens),
        cacheReadTextTokens: reportedCount(...cacheDetails.flatMap(detail => [detail?.cached_text_tokens, detail?.text_tokens])),
        cacheReadImageTokens: reportedCount(...cacheDetails.flatMap(detail => [detail?.cached_image_tokens, detail?.image_tokens])),
    };
}

export function conservativeChargeEstimate(charge: ChargeInput): number | null {
    if (charge.amountMicros !== null || charge.currency === 'XXX' || !/^[A-Z]{3}$/.test(charge.currency)) return null;
    const usage = objectValue(charge.usage);
    for (const candidate of [usage?.conservativeEstimate, usage?.estimate]) {
        const estimate = objectValue(candidate);
        if (estimate?.kind === 'conservative_estimate' && estimate.currency === charge.currency) {
            const amount = tokenCount(estimate.amountMicros);
            if (amount !== null) return amount;
        }
    }
    return null;
}

export function withChargeEvidence(snapshot: RequestSnapshot, response: NormalizedResponse, charge: ChargeInput): ChargeInput {
    const price = chargePriceForSnapshot(snapshot, charge.component);
    const imageTool = charge.component === 'image_generation' ? objectValue(snapshot.effectiveParameters?.imageGeneration) : null;
    const settlement: JsonValue = charge.component === 'image_generation'
        ? { ...objectValue(charge.usage), normalized: imageToolUsageEvidence(response) }
        : charge.usage;
    const usage: JsonObject = { settlement, priceSourceRef: price?.sourceRef ?? null,
        frozenAt: snapshot.frozenAt, snapshotHash: snapshot.snapshotHash,
        basis: charge.kind === 'provider_reported' ? 'provider_reported_cost'
            : charge.component === 'image_generation' && charge.amountMicros === null ? 'incomplete' : 'frozen_price_reported_usage' };
    if (typeof imageTool?.model === 'string') usage.componentModelId = imageTool.model;
    return { ...charge, usage };
}
