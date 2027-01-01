import type { PriceEntry } from '../accounting/usage.js';
import { canonicalJson } from '../protocol.js';
import type { JsonObject } from '../protocol.js';
import { sha256 } from '../providers/assemble.js';
import type { ProviderProfile } from '../providers/types.js';
import type { ModelEntry } from './catalog.js';
import { officialResponses, openAIImageModels as supportedModels } from './openai-images.js';

const reviewedAt = '2027-01-01T19:13:00.000Z';
const reviewDeadline = '2027-01-31T19:13:00.000Z';
const versionFor = (modelId: string) => `openai-images-2027-01-02-${modelId}`;
const allowedParameters = new Set(['background', 'quality', 'complexity', 'size', 'output_format', 'output_compression', 'n', 'moderation']);

function pricedParameters(parameters: JsonObject): boolean {
    return Object.keys(parameters).every(name => allowedParameters.has(name))
        && (parameters.output_format === undefined || parameters.output_format === 'png' || parameters.output_format === 'jpeg' || parameters.output_format === 'webp');
}

export function openAIImageRates(modelId: string, now: number) {
    if (!supportedModels.includes(modelId) || !Number.isFinite(now) || now < Date.parse(reviewedAt) || now >= Date.parse(reviewDeadline)) return;
    return {
        priceVersion: versionFor(modelId), currency: 'USD', unitTokens: 1_000_000,
        inputUncached: 8_000_000, inputCacheRead: 2_000_000, inputCacheWrite: null, output: 30_000_000,
        inputByModality: { text: 5_000_000, image: 8_000_000 }, inputCacheReadByModality: { text: 1_250_000, image: 2_000_000 },
        outputByModality: { image: 30_000_000 }, reasoningBilledSeparately: false,
        media: 'included_in_tokens' as const, serverTools: 'disabled' as const,
        sourceRef: `https://developers.openai.com/api/docs/models/${modelId}`, validFrom: reviewedAt, expiresAt: reviewDeadline,
    };
}

export function isOpenAIImagePrice(price: PriceEntry): boolean {
    return supportedModels.some(modelId => price.priceVersion === versionFor(modelId));
}

export type OpenAIImageRate = NonNullable<ReturnType<typeof openAIImageRates>>;

function sameRates(previous: PriceEntry, published: OpenAIImageRate): boolean {
    return previous.currency === published.currency && previous.unitTokens === published.unitTokens
        && previous.inputUncached === published.inputUncached && previous.inputCacheRead === published.inputCacheRead
        && previous.inputCacheWrite === null && previous.output === published.output && !previous.reasoningBilledSeparately
        && previous.reasoning == null && previous.media === published.media && previous.serverTools === published.serverTools
        && canonicalJson(previous.inputByModality ?? null) === canonicalJson(published.inputByModality)
        && canonicalJson(previous.inputCacheReadByModality ?? null) === canonicalJson(published.inputCacheReadByModality)
        && canonicalJson(previous.outputByModality ?? null) === canonicalJson(published.outputByModality);
}

export function matchesOpenAIImageRate(price: PriceEntry, modelId: string, parameters: JsonObject, now: number): price is OpenAIImageRate {
    const published = openAIImageRates(modelId, now);
    return !!published && price.priceVersion === published.priceVersion && price.sourceRef === published.sourceRef
        && price.validFrom === published.validFrom && Date.parse(price.expiresAt) > now
        && Date.parse(price.expiresAt) <= Date.parse(published.expiresAt)
        && pricedParameters(parameters) && price.parameterHash === sha256(canonicalJson(parameters)) && sameRates(price, published);
}

export function openAIImageRequestRate(profile: ProviderProfile, entry: ModelEntry, parameters: JsonObject,
    previous: PriceEntry | null, now: number): PriceEntry | null {
    const rate = openAIImageRates(entry.modelId, now);
    if (!rate || !officialResponses(profile)
        || entry.protocol !== 'openai_responses' || entry.routeId !== null || entry.retired || entry.rawMetadata.id !== entry.modelId) return null;
    if (!pricedParameters(parameters)) return null;
    const parameterHash = sha256(canonicalJson(parameters));
    const scope = entry.pricing.scope;
    if (scope.endpoint !== profile.baseUrl.replace(/\/+$/, '') || scope.modelId !== entry.modelId || scope.routeId !== null
        || !Number.isFinite(Date.parse(entry.pricing.observedAt)) || Date.parse(entry.pricing.observedAt) > now) return null;
    if (previous ? !sameRates(previous, rate) || !Number.isFinite(Date.parse(previous.validFrom)) || Date.parse(previous.validFrom) > now
        || previous.coversAllParameters === false || (previous.parameterHash !== undefined && previous.parameterHash !== parameterHash)
        : entry.pricing.status !== 'unknown') return null;
    const deadline = Math.min(Date.parse(rate.expiresAt), Date.parse(entry.pricing.expiresAt), previous ? Date.parse(previous.expiresAt) : Infinity);
    if (!Number.isFinite(deadline) || deadline <= now) return null;
    return { ...rate, expiresAt: new Date(deadline).toISOString(), parameterHash };
}
