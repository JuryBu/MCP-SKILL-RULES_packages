import { canonicalJson } from '../protocol.js';
import { objectValue } from '../providers/assemble.js';
import { normalizeAnthropicResponse } from '../providers/anthropic.js';
import { normalizeChatResponse } from '../providers/compatible-chat.js';
import { normalizeGeminiResponse } from '../providers/gemini.js';
import { decodeResponse } from '../providers/http.js';
import { normalizeRequestedResponse } from '../providers/openai-responses.js';
import { isOpenAIImagesEndpoint } from './openai-image-usage.js';
import { normalizeImagesResponse } from '../providers/openai-images.js';
import { requestProviderResponse } from '../providers/streaming.js';
import type { NormalizedResponse, ProviderAttempt, ProviderProtocol, RawProviderResponse } from '../providers/types.js';
import { normalizeProgrokUsage, normalizeScopedProviderUsage } from './usage.js';

const normalizers: Record<Exclude<ProviderProtocol, 'openai_responses'>, (attemptId: string, raw: RawProviderResponse) => NormalizedResponse> = {
    compatible_chat: normalizeChatResponse,
    progrok: normalizeChatResponse,
    gemini: normalizeGeminiResponse,

    anthropic: normalizeAnthropicResponse,
};

export async function normalizeRetainedProviderResponse(attempt: ProviderAttempt, raw: RawProviderResponse): Promise<NormalizedResponse | null> {
    if (!objectValue(raw) || !Number.isInteger(raw.httpStatus) || raw.httpStatus < 200 || raw.httpStatus >= 300
        || raw.parseError || raw.rawRef || !objectValue(raw.json) || typeof raw.body !== 'string' || !raw.body) return null;
    const { snapshot } = attempt;
    const { protocol, routePolicy } = snapshot.profile;
    try {
        const wire = { status: raw.httpStatus, headers: raw.headers ?? {}, body: raw.body };
        const directImages = isOpenAIImagesEndpoint(snapshot);
        const normalize = protocol === 'openai_responses'
            ? (id: string, raw: RawProviderResponse) => (directImages ? normalizeImagesResponse : normalizeRequestedResponse)(id, raw, snapshot)
            : normalizers[protocol];
        let decoded: RawProviderResponse;
        if (raw.stream) {
            if (!snapshot.streaming || raw.stream.protocol !== protocol || raw.stream.complete !== true
                || !Number.isSafeInteger(raw.stream.eventCount) || raw.stream.eventCount < 1) return null;
            const retainedTransport = { request: async () => wire };
            decoded = await requestProviderResponse(attempt, { transport: retainedTransport },
                { method: 'POST', url: snapshot.endpoint, headers: {}, timeoutMs: 1000 }, normalize);
            if (decoded.stream?.complete !== true || decoded.stream.protocol !== protocol
                || decoded.stream.eventCount !== raw.stream.eventCount) return null;
        } else {
            decoded = decodeResponse(wire, protocol, snapshot.endpoint);
        }
        if (!decoded.json || canonicalJson(decoded.json) !== canonicalJson(raw.json)) return null;
        const response = normalize(attempt.attemptId, decoded);
        if (!response.complete || response.problems.length || !(response.providerResponseId?.trim() || directImages && response.providerRequestId?.trim())
            || response.modelId !== null && !routePolicy.allowedModels.includes(response.modelId)
            || response.routeId !== null && routePolicy.allowedRoutes.length > 0 && !routePolicy.allowedRoutes.includes(response.routeId)
            || routePolicy.kind === 'pinned_aggregator' && response.routeId === null) return null;
        const usage = protocol === 'progrok' ? normalizeProgrokUsage(decoded.json.usage) : response.usage;
        return { ...response, usage: normalizeScopedProviderUsage(usage, snapshot.endpoint), canExecuteTools: false };
    } catch { return null; }
}
