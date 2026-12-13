import type { PriceEntry } from '../accounting/usage.js';
import { canonicalJson } from '../protocol.js';
import type { JsonObject } from '../protocol.js';
import { objectValue, sha256 } from '../providers/assemble.js';
import type { ProviderProfile } from '../providers/types.js';
import type { ModelEntry } from './catalog.js';

const model = 'gemini-nano-banana-3';
export const imagePriceVersion = 'google-standard-2026-12-13-' + model;
const reviewedAt = '2026-12-13T07:49:00.000Z';
const reviewDeadline = '2027-01-12T07:49:00.000Z';
const requiredNumbers = { unitTokens: 1_000_000, inputUncached: 1_500_000, output: 30_000_000, reasoning: 7_500_000 };
const rates = { text: 7_500_000, image: 30_000_000 };

export function standardImageRates(modelId: string, now: number) {
    if (modelId !== model || now < Date.parse(reviewedAt) || now >= Date.parse(reviewDeadline)) return;
    return { currency: 'USD', ...requiredNumbers, outputByModality: { ...rates }, sourceRef: 'https://aistudio.google.com/docs/pricing#' + model,
        validFrom: reviewedAt, expiresAt: reviewDeadline };
}

function compatibleRate(price: PriceEntry, now: number): boolean {
    return price.currency === 'USD' && price.coversAllParameters === undefined && price.parameterHash === undefined
        && Date.parse(price.validFrom) <= now && Date.parse(price.expiresAt) > now
        && price.inputCacheRead === null && price.inputCacheWrite === null && price.inputCacheReadUpperBound === undefined
        && (price.reasoningBilledSeparately === undefined || price.reasoningBilledSeparately === true)
        && (price.media === undefined || price.media === 'included_in_tokens') && (price.serverTools === undefined || price.serverTools === 'disabled')
        && price.unitTokens === requiredNumbers.unitTokens && price.inputUncached === requiredNumbers.inputUncached
        && price.output === requiredNumbers.output && price.reasoning === requiredNumbers.reasoning
        && !!price.outputByModality && canonicalJson(price.outputByModality) === canonicalJson(rates);
}

export function imageRequestRate(profile: ProviderProfile, entry: ModelEntry, parameters: JsonObject,
    previous: PriceEntry | null, now: number): PriceEntry | null {
    const rate = standardImageRates(entry.modelId, now);
    if (!rate || profile.protocol !== 'gemini' || profile.routePolicy.kind !== 'direct'
        || profile.baseUrl.replace(/\/+$/, '') !== 'https://generativelanguage.googleapis.com/v1beta'
        || entry.routeId !== null || entry.protocol !== 'gemini' || entry.retired
        || entry.rawMetadata.name !== 'models/' + model || !Array.isArray(entry.rawMetadata.supportedGenerationMethods)
        || !entry.rawMetadata.supportedGenerationMethods.includes('generateContent')) return null;
    if (previous ? !compatibleRate(previous, now) : entry.pricing.status !== 'unknown') return null;
    const generation = objectValue(parameters.generationConfig);
    const imageConfig = objectValue(generation?.imageConfig);
    const thinking = objectValue(generation?.thinkingConfig);
    if (Object.keys(parameters).some(key => key !== 'generationConfig')
        || !generation || Object.keys(generation).some(key => !['responseModalities', 'imageConfig', 'thinkingConfig', 'topK', 'topP', 'temperature'].includes(key))
        || !Array.isArray(generation.responseModalities) || !generation.responseModalities.includes('IMAGE')
        || !generation.responseModalities.every(value => value === 'IMAGE' || value === 'TEXT')
        || (generation.imageConfig !== undefined && (!imageConfig || Object.keys(imageConfig).some(key => !['aspectRatio', 'imageSize'].includes(key))))
        || (imageConfig?.imageSize !== undefined && !['1K', '2K', '4K', '8K'].includes(String(imageConfig.imageSize)))
        || (generation.thinkingConfig !== undefined && (!thinking || Object.keys(thinking).some(key => key !== 'thinkingLevel')))) return null;
    const expiresAt = new Date(Math.min(Date.parse(rate.expiresAt), Date.parse(entry.maxOutputTokens.expiresAt),
        Date.parse(entry.contextWindow.expiresAt), ...(previous ? [Date.parse(previous.expiresAt), Date.parse(entry.pricing.expiresAt)] : []))).toISOString();
    if (Date.parse(expiresAt) <= now) return null;
    return { ...rate, expiresAt, priceVersion: imagePriceVersion, parameterHash: sha256(canonicalJson(parameters)),
        inputCacheRead: null, inputCacheWrite: null, inputCacheReadUpperBound: rate.inputUncached, reasoningBilledSeparately: true,
        media: 'included_in_tokens', serverTools: 'disabled' };
}
