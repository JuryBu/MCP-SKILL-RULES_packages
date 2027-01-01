import type { JsonObject } from '../protocol.js';
import { objectValue, stringValue } from './assemble.js';

function hasProviderResult(json: JsonObject | null | undefined): boolean {
    return json != null && (Boolean(stringValue(json.responseId))
        || /^(?:resp_|msg_|chatcmpl-)/.test(stringValue(json.id) ?? '')
        || ['output', 'candidates', 'choices', 'content', 'tool_calls'].some(key => Array.isArray(json[key]) && json[key].length > 0)
        || ['output_text', 'content'].some(key => Boolean(stringValue(json[key])))
        || Boolean(objectValue(json.promptFeedback)?.blockReason));
}

export function providerExecutionEvidence(json: JsonObject | null | undefined): {
    native: JsonObject | null; result: JsonObject | null; usageSource: JsonObject | undefined; present: boolean;
} {
    const native = objectValue(json?.error) ?? (json?.type === 'error' ? json : null);
    const result = objectValue(json?.response);
    const errorResult = objectValue(native?.response);
    const sources = [json, result, errorResult, native];
    const usageSource = sources.find((source): source is JsonObject => source != null && (source.usage != null || source.usageMetadata != null));
    const imageEvidence = sources.some(source => source != null && (source.tool_usage != null
        || Array.isArray(source.data) && source.data.some(item => objectValue(item)?.b64_json != null)));
    return { native, result: result ?? errorResult, usageSource, present: imageEvidence || usageSource !== undefined
        || hasProviderResult(json) || [result, errorResult].some(source => hasProviderResult(source) || Boolean(stringValue(source?.id))) };
}
