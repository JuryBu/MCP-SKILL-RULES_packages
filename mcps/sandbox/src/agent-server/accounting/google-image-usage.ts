import { imagePriceVersion } from '../models/google-image-rate.js';
import { objectValue } from '../providers/assemble.js';
import type { NormalizedResponse, RequestSnapshot } from '../providers/types.js';
import { priceUsage } from './usage.js';
import type { CostEstimate, PriceEntry } from './usage.js';

export function imageCharge(snapshot: RequestSnapshot, response: NormalizedResponse, price: PriceEntry): CostEstimate | null {
    const usage = response.usage;
    const raw = objectValue(usage.raw);
    const model = 'gemini-nano-banana-3';
    if (price.priceVersion !== imagePriceVersion || snapshot.modelId !== model || snapshot.profile.protocol !== 'gemini'
        || snapshot.profile.routePolicy.kind !== 'direct' || !snapshot.endpoint.startsWith('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':')
        || (response.modelId && response.modelId !== model) || !raw || raw.serviceTier !== 'standard'
        || [raw.cachedContentTokenCount, raw.toolUsePromptTokenCount, raw.cache_creation_input_tokens].some(value => value !== undefined && value !== 0)
        || (raw.cacheTokensDetails !== undefined && (!Array.isArray(raw.cacheTokensDetails) || raw.cacheTokensDetails.length))
        || usage.inputTokens === null || usage.outputTokens === null || usage.reasoningTokens === null
        || usage.totalTokens !== usage.inputTokens + usage.outputTokens + usage.reasoningTokens
        || !response.blocks.some(block => block.type === 'image') || response.toolCalls.length) return null;
    const now = Date.parse(snapshot.frozenAt);
    const estimate = priceUsage(usage, price, now, { inputCachePolicy: 'uniform_input' });
    if (estimate.amountMicros !== null) return estimate;
    const details = usage.modalityUsage?.output.tokens;
    if (!details || usage.issues.length !== 1 || usage.issues[0] !== 'output_modality_bucket_mismatch'
        || !(details.image > 0) || Object.keys(details).some(name => !['text', 'image'].includes(name))
        || !price.outputByModality || price.output === null) return estimate;
    const unclassified = usage.outputTokens - Object.values(details).reduce((sum, count) => sum + count, 0);
    if (unclassified <= 0) return estimate;
    const ceiling = priceUsage({ ...usage, issues: [], outputTokenDetails: { ...details, unclassified } },
        { ...price, outputByModality: { ...price.outputByModality, unclassified: price.output } }, now, { inputCachePolicy: 'uniform_input' });
    return { ...ceiling, kind: 'conservative_estimate', assumptions: [...(ceiling.assumptions ?? []), 'unclassified_output_at_max_rate'] };
}
