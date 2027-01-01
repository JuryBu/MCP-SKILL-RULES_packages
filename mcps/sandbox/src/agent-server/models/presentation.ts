import type { ProviderProfile } from '../providers/types.js';
import { objectValue } from '../providers/assemble.js';
import type { ModelEntry } from './catalog.js';
import { imageGeneration } from './image-generation.js';
import { describeOpenAIImages, openAIImageEntry } from './openai-images.js';
import { openAIImageRates } from './openai-image-rate.js';
import { evidenceFreshness } from './catalog-state.js';
import { getOfficialReferencePricing } from './official-pricing-reference.js';

export function storedEntry(value: unknown): ModelEntry {
    if (!value || Array.isArray(value) || typeof value !== 'object') return value as ModelEntry;
    const { imageGeneration: _imageGeneration, advertised: _advertised, ...entry } = value as Record<string, unknown>;
    return entry as unknown as ModelEntry;
}

export function describeEntry(value: ModelEntry, profile: ProviderProfile | null, revision: number | null, now: number) {
    const entry = storedEntry(value);
    if (!profile || profile.revision !== revision || entry.retired || entry.routeId !== null || profile.routePolicy.kind !== 'direct'
        || profile.protocol !== entry.protocol || entry.contextWindow.scope.endpoint !== profile.baseUrl.replace(/\/+$/, '')
        || entry.contextWindow.scope.modelId !== entry.modelId || entry.contextWindow.scope.routeId !== null
        || evidenceFreshness(entry.contextWindow, now) !== 'current') return entry;
    const images = openAIImageEntry(profile, entry, now);
    if (images) return { ...images, imageGeneration: describeOpenAIImages(images, now, openAIImageRates(images.modelId, now)) };
    const image = imageGeneration(profile, entry, now);
    if (image) return { ...entry, imageGeneration: image };
    const officialRef = getOfficialReferencePricing(profile, entry.modelId, now);
    if (officialRef) {
        return {
            ...entry,
            advertised: {
                sourceRef: officialRef.sourceRefs.CNY,
                observedAt: officialRef.reviewedAt,
                expiresAt: officialRef.expiresAt,
                referenceRates: {
                    unitTokens: officialRef.unitTokens,
                    peakWindow: officialRef.peakWindow,
                    currencies: officialRef.currencies,
                    forBilling: false as const,
                },
            },
        };
    }
    if (entry.protocol !== 'compatible_chat' || entry.rawMetadata.id !== entry.modelId
        || !/^https:\/\/opencode\.ai\/inference\/go\/openai\/v1\/?$/.test(profile.baseUrl)) return entry;
    const capabilities = objectValue(entry.rawMetadata.capabilities);
    const cost = objectValue(entry.rawMetadata.cost);
    const text = objectValue(cost?.text);
    const input = objectValue(text?.input);
    const output = objectValue(text?.output);
    const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
    const conditional = [cost?.multipliers, input?.overrides, output?.overrides].some(item => Array.isArray(item) && item.length);
    const parameters = ['temperature', 'top_p', 'top_k', 'structured_output'].filter(name => capabilities?.[name] === true);
    return { ...entry, advertised: { parameters, sourceRef: 'https://opencode.ai/docs/console/api/models/',
        observedAt: entry.contextWindow.observedAt, expiresAt: entry.contextWindow.expiresAt,
        ...(text ? { textRates: { input: number(input?.price), cacheRead: number(objectValue(input?.cache)?.read),
            output: number(output?.price), conditional, source: 'rawMetadata.cost', forBilling: false } } : {}) } };
}
