import { matchesOpenAIImageRate } from '../models/openai-image-rate.js';
import type { OpenAIImageRate } from '../models/openai-image-rate.js';
import { officialResponses, openAIImageMime } from '../models/openai-images.js';
import type { JsonObject, JsonValue } from '../protocol.js';
import { objectValue } from '../providers/assemble.js';
import type { NormalizedResponse, RequestSnapshot } from '../providers/types.js';
import { tokenCount } from './usage.js';
import type { CostEstimate, PriceEntry } from './usage.js';

export function isOpenAIImagesEndpoint(snapshot: RequestSnapshot): boolean {
    return snapshot.profile.protocol === 'openai_responses'
        && (snapshot.endpoint === 'https://api.openai.com/v1/images/generations'
            || snapshot.endpoint === 'https://api.openai.com/v1/images/edits');
}

function modalityCounts(value: JsonValue | undefined, extras: string[] = []) {
    const detail = value == null ? {} : objectValue(value);
    if (!detail || Object.keys(detail).some(key => !['text_tokens', 'image_tokens', ...extras].includes(key))) return null;
    const hasText = Object.hasOwn(detail, 'text_tokens');
    const hasImage = Object.hasOwn(detail, 'image_tokens');
    const text = hasText ? tokenCount(detail.text_tokens) : 0;
    const image = hasImage ? tokenCount(detail.image_tokens) : 0;
    if (text === null || image === null || !Number.isSafeInteger(text + image)) return null;
    return { text, image, total: text + image, hasText, hasImage, complete: hasText && hasImage };
}

function hasRecordedUsage(value: JsonValue | undefined, depth = 0): boolean {
    if (value == null || value === false || value === 0 || value === '') return false;
    if (depth >= 5) return true;
    if (Array.isArray(value)) return value.some(item => hasRecordedUsage(item, depth + 1));
    const detail = objectValue(value);
    return detail ? Object.values(detail).some(item => hasRecordedUsage(item, depth + 1)) : true;
}

function imageCacheUsage(...sources: Array<JsonObject | null | undefined>) {
    const cache: { total?: number; text?: number; image?: number } = {};
    const merge = (key: keyof typeof cache, value: JsonValue | undefined) => {
        if (value == null) return true;
        const count = tokenCount(value);
        if (count === null || (cache[key] !== undefined && cache[key] !== count)) return false;
        cache[key] = count;
        return true;
    };
    for (const source of sources) {
        if (!merge('total', source?.cached_tokens)) return null;
        const value = source?.cached_tokens_details;
        if (value == null) continue;
        const detail = objectValue(value);
        if (!detail) return null;
        for (const [key, tokens] of Object.entries(detail)) {
            const modality = key === 'cached_text_tokens' || key === 'text_tokens' ? 'text'
                : key === 'cached_image_tokens' || key === 'image_tokens' ? 'image' : null;
            if (!modality || !merge(modality, tokens)) return null;
        }
    }
    return cache;
}

export function openAIImageCharge(snapshot: RequestSnapshot, response: NormalizedResponse, price: PriceEntry): CostEstimate | null {
    if (!isOpenAIImagesEndpoint(snapshot) || !officialResponses(snapshot.profile)
        || (response.modelId !== null && response.modelId !== snapshot.modelId) || response.routeId !== null
        || response.toolCalls.length || response.raw.stream
        || !matchesOpenAIImageRate(price, snapshot.modelId, snapshot.effectiveParameters, Date.parse(snapshot.frozenAt))) return null;
    return imageCost(response, price, objectValue(response.usage.raw), response.raw.json);
}

export function openAIImageToolCharge(snapshot: RequestSnapshot, response: NormalizedResponse): CostEstimate | null {
    const price = snapshot.imageToolPricing;
    const tool = objectValue(snapshot.effectiveParameters?.imageGeneration);
    if (!price || !tool || snapshot.profile.protocol !== 'openai_responses' || snapshot.profile.routePolicy.kind !== 'direct'
        || snapshot.endpoint !== 'https://api.openai.com/v1/responses' || response.routeId !== null || response.toolCalls.length
        || !response.complete || response.problems.length || response.stop.kind !== 'completed' || !response.raw.json
        || response.usage.providerCostMicros != null || response.blocks.filter(block => block.type === 'image').length !== 1) return null;
    const { model, action: _action, ...settings } = tool;
    if (typeof model !== 'string' || !snapshot.profile.routePolicy.allowedModels.includes(model)
        || !matchesOpenAIImageRate(price, model, settings, Date.parse(snapshot.frozenAt))) return null;
    const data = response.raw.json;
    const calls = Array.isArray(data.output) ? data.output.map(objectValue).filter(item => item?.type === 'image_generation_call') : [];
    if (calls.length !== 1 || calls[0]?.status !== 'completed' || calls[0].model != null && calls[0].model !== model
        || data.service_tier != null && !['default', 'standard'].includes(String(data.service_tier))) return null;
    const toolUsage = objectValue(data.tool_usage);
    if (!toolUsage || Object.entries(toolUsage).some(([name, value]) => name !== 'image_gen' && hasRecordedUsage(value))) return null;
    return imageCost(response, price, objectValue(toolUsage.image_gen), calls[0]);
}

function imageCost(response: NormalizedResponse, price: OpenAIImageRate, usage: JsonObject | null, metadata?: JsonObject): CostEstimate {
    const unknown = (reason: string): CostEstimate => ({ amountMicros: null, currency: price.currency, priceVersion: price.priceVersion,
        missing: [reason], kind: 'calculated' });
    if (!usage) return unknown('image_usage');
    if ([usage.tool_usage, metadata?.tool_usage].some(value => hasRecordedUsage(value))) return unknown('image_tool_usage_pricing');
    if ([usage.service_tier, metadata?.service_tier].some(tier => tier != null && tier !== 'default' && tier !== 'standard')) {
        return unknown('image_service_tier_pricing');
    }
    const input = tokenCount(usage.input_tokens);
    const output = tokenCount(usage.output_tokens);
    const total = tokenCount(usage.total_tokens);
    if (input === null || output === null || output === 0 || !Number.isSafeInteger(input + output)
        || (usage.total_tokens != null && total !== input + output)) return unknown('image_token_totals');

    const format = openAIImageMime(metadata?.output_format);
    if ((metadata?.output_format != null && (!format || format === 'image/gif'))
        || response.blocks.some(block => block.type === 'image' && block.mime != null
            && (!['image/png', 'image/jpeg', 'image/webp'].includes(block.mime) || format && format !== block.mime))) {
        return unknown('image_format_pricing');
    }
    const inputDetails = objectValue(usage.input_tokens_details);
    const inputs = modalityCounts(usage.input_tokens_details, ['cached_tokens', 'cached_tokens_details']);
    const outputs = modalityCounts(usage.output_tokens_details);
    if (!inputs || inputs.total > input || (inputs.complete && inputs.total !== input) || !outputs || outputs.text > 0 || outputs.total > output
        || (outputs.complete && outputs.total !== output)) return unknown('image_token_modalities');

    const cached = imageCacheUsage(inputDetails, usage, metadata);
    if (!cached) return unknown('image_cache_usage');
    const namedCacheTokens = (cached.text ?? 0) + (cached.image ?? 0);
    const bothCacheModalities = cached.text !== undefined && cached.image !== undefined;
    const cache = cached.total ?? (bothCacheModalities ? namedCacheTokens : null);
    if (!Number.isSafeInteger(namedCacheTokens) || namedCacheTokens > (cache ?? input) || (cache !== null && cache > input)
        || (cached.total !== undefined && bothCacheModalities && cached.total !== namedCacheTokens)
        || (inputs.hasText && (cached.text ?? 0) > inputs.text) || (inputs.hasImage && (cached.image ?? 0) > inputs.image)) return unknown('image_cache_usage');
    let cachedText = 0;
    let cachedImage = 0;
    const assumptions: string[] = [];
    if (total === null) assumptions.push('image_total_tokens_not_reported');
    if (outputs.image !== output) assumptions.push('unclassified_image_output_at_published_rate');
    if (inputs.total < input) assumptions.push('unclassified_image_input_at_max_rate');
    if (cache !== 0 && input > 0) {
        if (cache !== null && inputs.total === input) {
            const minimum = Math.max(0, cache - inputs.image, cached.text ?? 0, cached.image === undefined ? 0 : cache - cached.image);
            const maximum = Math.min(cache, inputs.text, cached.text ?? cache, cached.image === undefined ? cache : cache - cached.image);
            if (minimum > maximum) return unknown('image_cache_usage');
            if (minimum === maximum) {
                cachedText = minimum;
                cachedImage = cache - minimum;
            }
        }
        if (cachedText + cachedImage === 0) assumptions.push('unknown_image_cache_split_at_uncached_rates');
    }
    const cost = (count: number, rate: number) => BigInt(count) * BigInt(rate);
    const unit = BigInt(price.unitTokens);
    const sum = cost(inputs.text - cachedText, price.inputByModality.text)
        + cost(inputs.image - cachedImage, price.inputByModality.image)
        + cost(input - inputs.total, price.inputUncached)
        + cost(cachedText, price.inputCacheReadByModality.text) + cost(cachedImage, price.inputCacheReadByModality.image)
        + cost(output, price.output);
    const amount = (sum + unit - 1n) / unit;
    if (amount > BigInt(Number.MAX_SAFE_INTEGER)) return unknown('image_charge_out_of_range');
    return { amountMicros: Number(amount), currency: price.currency, priceVersion: price.priceVersion, missing: [],
        kind: assumptions.length ? 'conservative_estimate' : 'calculated', assumptions };
}

export function hasResponsesImageGeneration(response: NormalizedResponse): boolean {
    const calls = response.raw.json?.output;
    const isImageCall = (value: JsonValue) => objectValue(value)?.type === 'image_generation_call';
    const toolNames = ['image_gen', 'image_generation', 'image_generation_call'];
    const isImageUsage = (value: JsonValue | undefined) => {
        const entries = Array.isArray(value) ? value : [value];
        return entries.some(entry => {
            const observation = objectValue(entry);
            return !!observation && (toolNames.some(name => hasRecordedUsage(observation[name]))
                || (typeof observation.type === 'string' && toolNames.includes(observation.type)
                    && Object.entries(observation).some(([key, recorded]) => key !== 'type' && hasRecordedUsage(recorded))));
        });
    };
    return (Array.isArray(calls) && calls.some(isImageCall)) || response.replayMessages.some(isImageCall)
        || response.blocks.some(block => isImageCall(block.native))
        || [response.raw.json?.tool_usage, objectValue(response.usage.raw)?.tool_usage].some(isImageUsage);
}
