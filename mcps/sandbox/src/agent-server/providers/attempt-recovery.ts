import { ProviderFault } from './types.js';
import type { NormalizedResponse, ProviderProtocol, RequestSnapshot } from './types.js';
import { failureHasExecutionEvidence } from './failure-accounting.js';
import { objectValue, stringValue } from './assemble.js';

export interface RetryProgress {
    provider: ProviderProtocol;
    retryAfterMs: number;
    retryNumber: number;
    maxRetries: number;
    operation: 'lookup' | 'resubmit';
    previousAttemptId: string;
    previousAcceptanceUnknown?: true;
}

const temporaryStatus = new Set([429, 500, 502, 503, 504, 529]);

export function originalResponseId(fault: ProviderFault, observed?: string): string | undefined {
    const raw = fault.rawResponse?.json;
    const candidate = observed ?? fault.partialResponse?.providerResponseId ?? stringValue(raw?.id)
        ?? stringValue(raw?.responseId) ?? stringValue(objectValue(raw?.response)?.id);
    return candidate && candidate.length <= 512 ? candidate : undefined;
}

export function retainObservedUsage(response: NormalizedResponse, fault: ProviderFault): NormalizedResponse {
    const observed = fault.usage ?? fault.partialResponse?.usage;
    if (!observed) return response;
    const usage = { ...response.usage };
    let retained = false;
    for (const key of ['inputTokens', 'inputUncachedTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
        'reasoningTokens', 'totalTokens'] as const) {
        if (usage[key] !== null || observed[key] === null) continue;
        usage[key] = observed[key];
        retained = true;
    }
    if (usage.providerCostMicros === null && observed.providerCostMicros !== null) {
        usage.providerCostMicros = observed.providerCostMicros;
        usage.providerCostCurrency = observed.providerCostCurrency;
        usage.providerCostBasis = observed.providerCostBasis;
        retained = true;
    }
    if (!retained) return response;
    usage.issues = [...new Set([...usage.issues, ...observed.issues, 'lookup_incomplete_usage'])];
    usage.raw = { original: observed.raw, lookup: usage.raw };
    return { ...response, usage };
}

function localToolOnly(declaration: unknown): boolean {
    const tool = objectValue(declaration);
    if (!tool) return false;
    if (tool.type === 'function') return Boolean(stringValue(tool.name) || stringValue(objectValue(tool.function)?.name));
    if (tool.type !== undefined) return false;
    if (Array.isArray(tool.functionDeclarations)) return Object.keys(tool).length === 1;
    return Boolean(stringValue(tool.name) && objectValue(tool.input_schema));
}

function pureGeneration(snapshot: RequestSnapshot): boolean {
    let parsed: unknown;
    try { parsed = JSON.parse(snapshot.body); } catch { return false; }
    const body = objectValue(parsed);
    if (!body || ![body.messages, body.input, body.contents].some(Array.isArray)) return false;
    const generation = objectValue(body.generationConfig) ?? objectValue(body.generation_config);
    const modalities = body.modalities ?? generation?.responseModalities ?? generation?.response_modalities;
    if (modalities !== undefined && (!Array.isArray(modalities)
        || modalities.some(value => typeof value !== 'string' || value.toLowerCase() !== 'text'))) return false;
    if (['conversation', 'background', 'web_search_options', 'mcp_servers', 'plugins', 'audio', 'image_config', 'imageConfig']
        .some(key => Boolean(body[key])) || generation?.imageConfig || generation?.image_config) return false;
    return body.tools === undefined || Array.isArray(body.tools) && body.tools.every(localToolOnly);
}

export function retryDisposition(snapshot: RequestSnapshot, fault: ProviderFault, sawPartial: boolean): 'safe' | 'reserved' | undefined {
    if (sawPartial || failureHasExecutionEvidence(fault) || originalResponseId(fault)) return;
    if (fault.acceptance === 'not_sent' && fault.retryable && fault.code === 'E_TRANSPORT_UNSENT') return 'safe';
    if (snapshot.profile.protocol === 'openai_responses') {
        if (/\/images\/(generations|edits)$/.test(snapshot.endpoint)) return;
        let tools;
        try { tools = objectValue(JSON.parse(snapshot.body))?.tools; } catch { return; }
        if (Array.isArray(tools) && tools.some(tool => objectValue(tool)?.type === 'image_generation')) return;
    }
    const temporary = fault.retryable && temporaryStatus.has(fault.httpStatus ?? 0)
        && ['E_RATE_LIMIT', 'E_PROVIDER_TEMPORARY', 'E_RESULT_UNKNOWN', 'E_RESPONSE_INCOMPLETE'].includes(fault.code);
    if (fault.acceptance === 'rejected' && fault.retryable
        && (temporary || fault.code === 'E_RATE_LIMIT' || fault.code === 'E_PROVIDER_TEMPORARY')) return 'safe';
    if (fault.acceptance !== 'unknown' || fault.partialResponse || fault.rawResponse?.stream) return;
    const cause = fault.transportCause;
    const droppedBeforeHeaders = fault.retryable && fault.code === 'E_RESULT_UNKNOWN' && fault.transportPhase === 'fetch_invoked'
        && fault.httpStatus === undefined && !fault.rawResponse && cause?.subPhase === 'awaiting_headers'
        && (cause.bytesWritten ?? 0) > 0;
    if ((temporary || droppedBeforeHeaders) && pureGeneration(snapshot)) return 'reserved';
}

export function retryDelay(index: number, random: number, minimum = 0): number {
    const cap = Math.min(30_000, 1000 * 2 ** index);
    const sample = Number.isFinite(random) ? Math.min(1, Math.max(0, random)) : 0.5;
    const spread = minimum > 0 ? Math.floor(Math.min(cap / 4, 500) * sample) : 0;
    return Math.max(1, Math.floor(sample * cap), minimum + spread);
}

export function preserveUnknown(previous: ProviderFault, reason: unknown): ProviderFault {
    if (previous.details && reason instanceof Error && reason !== previous) {
        previous.details.recoveryStopped = reason instanceof ProviderFault ? reason.code
            : 'code' in reason && typeof reason.code === 'string' && /^[A-Z_]{2,80}$/.test(reason.code) ? reason.code : 'RECOVERY_INTERRUPTED';
    }
    return previous;
}
