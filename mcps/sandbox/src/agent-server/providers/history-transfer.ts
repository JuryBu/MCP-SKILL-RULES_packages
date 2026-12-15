import { AgentFault } from '../protocol.js';
import type { JsonObject } from '../protocol.js';
import { AnthropicAdapter } from './anthropic.js';
import { checkToolResults, immutableJson, objectValue } from './assemble.js';
import { CompatibleChatAdapter } from './compatible-chat.js';
import { GeminiAdapter } from './gemini.js';
import { hasHistorySignature, malformedChatView, truncatedChatView } from './history-recovery.js';
import { OpenAIResponsesAdapter } from './openai-responses.js';
import { ProgrokAdapter } from './progrok.js';
import type { NativeSendView, NormalizedResponse, ProviderAdapter, ProviderProtocol, ToolResult } from './types.js';

export { hasHistorySignature, needsMalformedChatHistoryRaw } from './history-recovery.js';

export interface HistoryExchange {
    itemId: string;
    sourceProtocol: ProviderProtocol;
    sourceModelId: string | null;
    sourceEndpoint?: string;
    response: NormalizedResponse;
    results: ToolResult[];
    sourceAttempt?: { state: string; toolsAuthorized: boolean };
}

export interface HistoryTransferTarget { protocol: ProviderProtocol; modelId: string; endpoint?: string }
export interface HistoryTransferIssue { itemId: string; code: string; reason: string; nativeRefs: string[] }
export interface HistoryTransfer {
    response: NormalizedResponse;
    results: ToolResult[];
    provenance: { itemId: string; attemptId: string; sourceProtocol: ProviderProtocol; targetProtocol: ProviderProtocol;
        nativeRefs: string[]; callIds: string[]; operation: 'native_replay' | 'target_protocol_view' };
}

function transferFault(exchange: HistoryExchange, code: string, reason: string): never {
    throw new AgentFault(code, reason, { itemId: exchange.itemId, attemptId: exchange.response.attemptId,
        nativeRefs: [...exchange.response.blocks.map(block => block.nativeRef), ...exchange.response.toolCalls.map(call => call.nativeRef)] });
}

function historyEndpointIdentity(endpoint: string, protocol: ProviderProtocol, modelId: string): string | null {
    if (protocol !== 'gemini') return endpoint;
    try {
        const url = new URL(endpoint);
        const operation = url.pathname.match(/^(.*\/models\/([^/]+)):(generateContent|streamGenerateContent)$/);
        if (!operation || operation[2] !== encodeURIComponent(modelId.replace(/^models\//, ''))
            || url.username || url.password || url.hash) return null;
        if (operation[3] === 'streamGenerateContent') {
            const formats = url.searchParams.getAll('alt');
            if (formats.length && (formats.length !== 1 || formats[0] !== 'sse')) return null;
            url.searchParams.delete('alt');
        }
        url.pathname = `${operation[1]}:generateContent`;
        return url.href;
    } catch { return null; }
}

function compatibleHistoryEndpoints(exchange: HistoryExchange, target: HistoryTransferTarget): boolean {
    if (exchange.sourceEndpoint === undefined && target.endpoint === undefined) return true;
    if (!exchange.sourceEndpoint || !target.endpoint) return false;
    if (exchange.sourceEndpoint === target.endpoint) return true;
    const source = historyEndpointIdentity(exchange.sourceEndpoint, exchange.sourceProtocol, exchange.sourceModelId ?? '');
    const destination = historyEndpointIdentity(target.endpoint, target.protocol, target.modelId);
    return source !== null && source === destination;
}

const chatThoughtFields = new Set(['reasoning_content', 'reasoning', 'reasoning_details', 'reasoning_summary',
    'thinking', 'thought', 'redacted', 'redacted_thinking', 'redacted_reasoning', 'signature', 'thoughtSignature', 'thought_signature', 'encrypted_content']);

function replayForDifferentModel(message: JsonObject, protocol: ProviderProtocol): JsonObject | null {
    if (protocol === 'openai_responses') return message.type === 'reasoning' ? null : message;
    if (protocol === 'gemini' && Array.isArray(message.parts)) {
        const parts = message.parts.filter(part => objectValue(part)?.thought !== true);
        return parts.length === message.parts.length ? message : parts.length ? { ...message, parts } : null;
    }
    if (protocol === 'anthropic' && Array.isArray(message.content)) {
        const content = message.content.filter(part => !['thinking', 'redacted_thinking'].includes(String(objectValue(part)?.type)));
        return content.length === message.content.length ? message : content.length ? { ...message, content } : null;
    }
    if ((protocol === 'compatible_chat' || protocol === 'progrok') && message.role === 'assistant'
        && Object.keys(message).some(name => chatThoughtFields.has(name))) {
        return Object.fromEntries(Object.entries(message).filter(([name]) => !chatThoughtFields.has(name)));
    }
    return message;
}

function prepareHistoryTransfer(exchange: HistoryExchange, target: HistoryTransferTarget): HistoryTransfer {
    const { results } = exchange;
    const malformed = malformedChatView(exchange);
    const recovered = malformed?.response ?? truncatedChatView(exchange);
    const response = recovered ?? exchange.response;
    if (!recovered && exchange.sourceProtocol === 'compatible_chat' && response.stop?.kind === 'truncated'
        && response.replayMessages?.some(message => message.function_call != null || message.tool_calls != null)) {
        transferFault(exchange, 'E_HISTORY_INCOMPLETE', '截断的工具响应尚不能安全续接，请先核对原调用记录');
    }
    if (!recovered && exchange.sourceProtocol === 'compatible_chat' && !response.toolCalls.length
        && Array.isArray(response.stop?.native) && response.stop.native.includes('tool_calls')) {
        transferFault(exchange, 'E_HISTORY_INCOMPLETE', '工具响应缺少可执行的完整调用，需要沿原尝试核实');
    }
    if (!response.complete || response.problems.length || !Array.isArray(response.replayMessages)) {
        transferFault(exchange, 'E_HISTORY_INCOMPLETE', '该历史响应尚未完整确认，需要沿原尝试核实');
    }
    checkToolResults(response.toolCalls, results);
    if (response.toolCalls.length && !response.canExecuteTools) {
        transferFault(exchange, 'E_HISTORY_INCOMPLETE', '该历史工具响应尚未通过原执行的有效性检查');
    }
    const nativeRefs = malformed?.nativeRefs ?? [...response.blocks.map(block => block.nativeRef), ...response.toolCalls.map(call => call.nativeRef)];
    const sameProtocol = exchange.sourceProtocol === target.protocol;
    const sameModelRoute = sameProtocol && exchange.sourceModelId === target.modelId && compatibleHistoryEndpoints(exchange, target);
    const signed = hasHistorySignature([response.replayMessages, response.blocks, response.toolCalls, results]);
    if (signed && !sameModelRoute) {
        transferFault(exchange, 'E_HISTORY_SIGNATURE_INCOMPATIBLE', '该历史含原生签名，当前目标协议或模型尚无已核实的签名复用证据');
    }
    const provenance = { itemId: exchange.itemId, attemptId: response.attemptId, sourceProtocol: exchange.sourceProtocol,
        targetProtocol: target.protocol, nativeRefs, callIds: response.toolCalls.map(call => call.callId),
        operation: sameProtocol && !recovered ? 'native_replay' as const : 'target_protocol_view' as const };
    if (sameModelRoute) return { response, results, provenance };
    if (sameProtocol) {
        const replayMessages = response.replayMessages.map(message => replayForDifferentModel(message, target.protocol))
            .filter((message): message is JsonObject => message !== null);
        const changed = replayMessages.length !== response.replayMessages.length
            || replayMessages.some((message, index) => message !== response.replayMessages[index]);
        return changed ? { response: { ...response, replayMessages }, results,
            provenance: { ...provenance, operation: 'target_protocol_view' } } : { response, results, provenance };
    }
    const plainChatReasoning = exchange.sourceProtocol === 'compatible_chat' || exchange.sourceProtocol === 'progrok';
    const opaqueReasoning = response.replayMessages.some(message => message.type === 'reasoning'
        || message.reasoning_content !== undefined && (!plainChatReasoning
            || message.reasoning_content !== null && typeof message.reasoning_content !== 'string') || message.reasoning !== undefined
        || Array.isArray(message.content) && message.content.some(part => part && typeof part === 'object' && !Array.isArray(part)
            && ['thinking', 'redacted_thinking'].includes(String(part.type))));
    if (response.blocks.some(block => block.type !== 'text' || block.thought || typeof block.text !== 'string')
        || opaqueReasoning || results.some(result => result.nativeParts?.length)) {
        transferFault(exchange, 'E_HISTORY_CONTENT_UNSUPPORTED', '当前跨协议转换支持可见文本和完整工具配对，媒体及其它原生块需要单独核实');
    }
    if (response.toolCalls.some(call => call.candidateIndex !== 0) || response.blocks.some(block => block.candidateIndex !== 0)) {
        transferFault(exchange, 'E_HISTORY_CONTENT_UNSUPPORTED', '多候选历史需要先确定原会话采用的候选');
    }
    const ordinal = (index: number, nativeRef: string): number => {
        const position = nativeRef.match(/^output\/([0-9]+)(?:\/content\/([0-9]+))?$/);
        return exchange.sourceProtocol === 'openai_responses' && position ? Number(position[1]) * 1_000_000 + Number(position[2] ?? 0) : index;
    };
    const atoms = [
        ...response.blocks.map(block => ({ index: ordinal(block.index, block.nativeRef), text: block.text!, call: null })),
        ...response.toolCalls.map(call => ({ index: ordinal(call.index, call.nativeRef), text: null, call })),
    ].sort((left, right) => left.index - right.index || Number(left.call !== null) - Number(right.call !== null));
    const orderedResults = response.toolCalls.map(call => results.find(result => result.callId === call.callId)!);
    let replayMessages: JsonObject[];
    const toolCalls = response.toolCalls.map(call => ({ ...call, providerCallId: call.callId }));
    if (target.protocol === 'gemini') {
        const parts: JsonObject[] = atoms.map((atom): JsonObject => atom.call
            ? { functionCall: { name: atom.call.name, id: atom.call.callId, args: atom.call.arguments } } : { text: atom.text! });
        replayMessages = [{ role: 'model', parts }];
    } else if (target.protocol === 'compatible_chat' || target.protocol === 'progrok') {
        const text = response.blocks.map(block => block.text!).join('');
        replayMessages = [{ role: 'assistant', content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls.map(call => ({
            id: call.callId, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) } : {}) }];
    } else if (target.protocol === 'anthropic') {
        const content: JsonObject[] = atoms.map((atom): JsonObject => atom.call ? { type: 'tool_use', id: atom.call.callId,
            name: atom.call.name, input: atom.call.arguments } : { type: 'text', text: atom.text! });
        replayMessages = [{ role: 'assistant', content }];
    } else {
        replayMessages = atoms.map((atom): JsonObject => atom.call ? { type: 'function_call', call_id: atom.call.callId, name: atom.call.name,
            arguments: JSON.stringify(atom.call.arguments) } : { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: atom.text! }] });
    }
    if (!atoms.length) transferFault(exchange, 'E_HISTORY_CONTENT_UNSUPPORTED', '该历史没有可转换的文本或工具调用');
    return { response: { ...response, toolCalls, replayMessages }, results: orderedResults, provenance };
}

export function convertHistoryExchange(exchange: HistoryExchange, target: HistoryTransferTarget): HistoryTransfer {
    return immutableJson(prepareHistoryTransfer(exchange, target));
}

export function preflightHistoryTransfer(exchanges: HistoryExchange[], target: HistoryTransferTarget): {
    allowed: boolean; target: HistoryTransferTarget; checkedItems: number; issues: HistoryTransferIssue[];
} {
    const issues: HistoryTransferIssue[] = [];
    for (const exchange of exchanges) {
        try { convertHistoryExchange(exchange, target); }
        catch (error) {
            if (!(error instanceof AgentFault)) throw error;
            issues.push({ itemId: exchange.itemId, code: error.code, reason: error.message,
                nativeRefs: [...exchange.response.blocks.map(block => block.nativeRef), ...exchange.response.toolCalls.map(call => call.nativeRef)] });
        }
    }
    return { allowed: issues.length === 0, target: { ...target }, checkedItems: exchanges.length, issues };
}

type HistoryAdapter = Pick<ProviderAdapter, 'protocol' | 'continueView'> & {
    continueHistoryView?: ProviderAdapter['continueView'];
};
type AppendedHistory = { view: NativeSendView; provenance: HistoryTransfer['provenance'] };

function historyField(protocol: ProviderProtocol): 'contents' | 'input' | 'messages' {
    return protocol === 'gemini' ? 'contents' : protocol === 'openai_responses' ? 'input' : 'messages';
}

function historyTarget(adapter: HistoryAdapter, view: NativeSendView, modelId: string, endpoint?: string): HistoryTransferTarget {
    if (view.protocol !== adapter.protocol) throw new AgentFault('E_PROTOCOL_MISMATCH', '目标历史视图与目标适配器协议不同');
    return { protocol: adapter.protocol, modelId, ...(endpoint ? { endpoint } : {}) };
}

export function appendTransferredHistory(adapter: HistoryAdapter, view: NativeSendView, exchange: HistoryExchange,
    modelId: string, endpoint?: string): AppendedHistory {
    const converted = convertHistoryExchange(exchange, historyTarget(adapter, view, modelId, endpoint));
    const field = historyField(view.protocol);
    const append = adapter.continueHistoryView ?? adapter.continueView;
    const next = converted.response.toolCalls.length ? append.call(adapter, view, converted.response, converted.results)
        : { ...view, [field]: [...(view[field] ?? []), ...converted.response.replayMessages] };
    return { view: immutableJson(next), provenance: converted.provenance };
}

const prefixIndependentContinuations = new Set<ProviderAdapter['continueView']>([
    CompatibleChatAdapter.prototype.continueHistoryView,
    ProgrokAdapter.prototype.continueView,
    GeminiAdapter.prototype.continueView,
    AnthropicAdapter.prototype.continueView,
    OpenAIResponsesAdapter.prototype.continueView,
]);

export function appendHistoryForBuild(adapter: HistoryAdapter, view: NativeSendView, exchange: HistoryExchange,
    modelId: string, endpoint?: string): AppendedHistory {
    const converted = prepareHistoryTransfer(exchange, historyTarget(adapter, view, modelId, endpoint));
    const field = historyField(view.protocol);
    const append = adapter.continueHistoryView ?? adapter.continueView;
    let messages = converted.response.replayMessages;
    if (converted.response.toolCalls.length) {
        if (!prefixIndependentContinuations.has(append)) {
            const owned = immutableJson(converted);
            const next = immutableJson(append.call(adapter, view, owned.response, owned.results));
            return { view: { ...next, [field]: [...(next[field] ?? [])] }, provenance: owned.provenance };
        }
        const suffix = append.call(adapter, { protocol: view.protocol }, converted.response, immutableJson(converted.results));
        messages = suffix[field] ?? [];
    }
    const owned = immutableJson({ messages, provenance: converted.provenance });
    const prefix = view[field];
    const writable = prefix && !Object.isFrozen(view) && Object.isExtensible(prefix) ? prefix : [...(prefix ?? [])];
    for (const message of owned.messages) writable.push(message);
    return { view: writable === prefix ? view : { ...view, [field]: writable }, provenance: owned.provenance };
}

export function validateHistoryTransferBoundary(view: NativeSendView, transfers: HistoryTransfer['provenance'][]): void {
    if (view.protocol !== 'gemini') return;
    const migrated = transfers.filter(item => item.sourceProtocol !== 'gemini' && item.targetProtocol === 'gemini' && item.callIds.length);
    if (!migrated.length) return;
    const callIds = new Set(migrated.flatMap(item => item.callIds));
    let latestImportedCall = -1;
    let latestUserText = -1;
    for (const [index, message] of (view.contents ?? []).entries()) {
        if (!Array.isArray(message.parts)) continue;
        for (const part of message.parts) {
            if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
            if (message.role === 'user' && typeof part.text === 'string' && part.text.length) latestUserText = index;
            const call = part.functionCall;
            if (call && typeof call === 'object' && !Array.isArray(call) && typeof call.id === 'string' && callIds.has(call.id)) latestImportedCall = index;
        }
    }
    if (latestImportedCall >= latestUserText) throw new AgentFault('E_HISTORY_TARGET_TURN_REQUIRED',
        '迁移到Gemini的无签名工具历史需要在完整工具配对后接续一条真实用户文本，保留原工具结果',
        { itemIds: migrated.map(item => item.itemId), latestImportedCall, latestUserText });
}
