import type { NormalizedResponse } from './providers/types.js';

const FORMAT_REPAIR_PROBLEMS = new Set([
    'E_TOOL_ARGUMENTS',
    'E_TOOL_UNDECLARED',
    'E_RESPONSE_EMPTY',
]);

function messageContainsToolCall(message: unknown): boolean {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
    const record = message as Record<string, unknown>;
    if (Array.isArray(record.tool_calls) && record.tool_calls.length > 0) return true;
    if (record.type === 'function_call') return true;
    if (Array.isArray(record.parts) && record.parts.some(part => {
        if (!part || typeof part !== 'object' || Array.isArray(part)) return false;
        const obj = part as Record<string, unknown>;
        return 'functionCall' in obj || 'function_call' in obj;
    })) return true;
    if (Array.isArray(record.content) && record.content.some(block => {
        if (!block || typeof block !== 'object' || Array.isArray(block)) return false;
        return (block as Record<string, unknown>).type === 'tool_use';
    })) return true;
    return false;
}

/**
 * Hard invariant: only complete, well-formed, replay-safe model responses may be indexed
 * with effective=true into the active replay history chain. Malformed tool calls or
 * unknown-stop responses remain persisted in journal/items with effective=false for audit
 * and billing without ever poisoning subsequent runs.resume / runs.start calls.
 */
export function isReplayableModelResponse(response: NormalizedResponse): boolean {
    if (!response || typeof response !== 'object') return false;
    if (!response.complete) return false;
    if (!Array.isArray(response.replayMessages)) return false;
    if (response.toolCalls.length > 0 && !response.canExecuteTools) return false;
    if (response.stop?.kind === 'unknown') return false;
    if (Array.isArray(response.problems) && response.problems.length > 0) return false;
    if (response.toolCalls.length === 0 && response.replayMessages.some(messageContainsToolCall)) {
        return false;
    }
    return true;
}

/**
 * Identifies zero-side-effect model formatting mistakes (e.g. invalid JSON in tool_calls
 * arguments, undeclared tool name, empty response) where tools were NOT authorized or
 * executed, allowing bounded in-round self-correction feedback without altering history.
 */
export function isRepairableModelFormatMistake(response: NormalizedResponse): boolean {
    if (!response || typeof response !== 'object') return false;
    // Hard zero-side-effect invariant: response must be complete and zero tools authorized
    if (!response.complete || response.canExecuteTools || response.blocks.some(block => block.type === 'image')) return false;
    const problems = Array.isArray(response.problems) ? response.problems : [];
    if (problems.length > 0) {
        // Every problem must be a pure formatting mistake; never retry E_ROUTE_MISMATCH, E_RESPONSE_INCOMPLETE, E_MEDIA_INVALID, etc.
        return problems.every(code => FORMAT_REPAIR_PROBLEMS.has(code));
    }
    if (response.toolCalls.length === 0 && response.stop?.kind === 'unknown') {
        const hasVisibleText = Array.isArray(response.blocks) && response.blocks.some(
            block => block.type === 'text' && !block.thought && typeof block.text === 'string' && block.text.trim().length > 0,
        );
        if (!hasVisibleText) return true;
    }
    return false;
}

export function buildFormatCorrectionFeedback(response: NormalizedResponse, attemptNumber: number): string {
    const problems = Array.isArray(response.problems) && response.problems.length
        ? response.problems.join(', ')
        : `stop=${response.stop?.kind ?? 'unknown'}`;
    return [
        `[System format correction #${attemptNumber}] Your previous response could not be executed (${problems}) and no tool was invoked.`,
        'Please re-emit either valid JSON tool call arguments (ensure all quotes and backslashes inside JSON strings are properly escaped, and only call declared tools) or a direct text response.',
    ].join(' ');
}
