import { canonicalJson } from '../protocol.js';
import { objectValue } from './assemble.js';
import type { HistoryExchange } from './history-transfer.js';
import type { NormalizedResponse, RawProviderResponse } from './types.js';

function hasNativeEvidence(value: unknown, recovery: boolean): boolean {
    const pending: unknown[] = [value];
    const seen = new WeakSet<object>();
    while (pending.length) {
        const current = pending.pop();
        if (!current || typeof current !== 'object') continue;
        if (seen.has(current)) continue;
        seen.add(current);
        for (const [name, entry] of Object.entries(current)) {
            if (recovery && /^(?:signature|thought_?signature|encrypted_?content)$/i.test(name)
                && entry != null && entry !== '') return true;
            if (recovery && /^(?:(?:tool|function)_?(?:results?|outputs?|responses?)|server_?tool_?use|executed_?tools)$/i.test(name)
                && entry != null && entry !== false && entry !== '' && entry !== 0 && (!Array.isArray(entry) || entry.length > 0)) return true;
            if (recovery && (name === 'role' && (entry === 'tool' || entry === 'function')
                || name === 'type' && typeof entry === 'string'
                    && /^(?:tool_result|tool_response|function_call_output|server_tool_use)$/u.test(entry))) return true;
            if (/^(?:thought_?signature|encrypted_content)$/i.test(name) && typeof entry === 'string' && entry.length) return true;
            if (name === 'signature' && ['thinking', 'redacted_thinking', 'reasoning'].includes(String((current as Record<string, unknown>).type))
                && typeof entry === 'string' && entry.length) return true;
            if (entry && typeof entry === 'object' && (recovery || !['arguments', 'args', 'input', 'response', 'result'].includes(name))) pending.push(entry);
        }
    }
    return false;
}

export function hasHistorySignature(value: unknown): boolean {
    return hasNativeEvidence(value, false);
}

export function truncatedChatView(exchange: HistoryExchange): NormalizedResponse | null {
    const { response, results, sourceProtocol } = exchange;
    if (sourceProtocol !== 'compatible_chat' || !response.complete || response.stop?.kind !== 'truncated'
        || response.canExecuteTools || response.toolCalls.length || results.length || response.raw.stream?.complete === false
        || response.raw.httpStatus !== 200 || response.raw.parseError || !Array.isArray(response.replayMessages)
        || response.replayMessages.length !== 1 || response.problems.some(code => code !== 'E_TOOL_ARGUMENTS')
        || !Array.isArray(response.stop.native) || response.stop.native.length !== 1 || response.stop.native[0] !== 'length'
        || hasHistorySignature([response.replayMessages, response.blocks])
        || response.blocks.some(block => block.type !== 'text' || block.thought || block.candidateIndex !== 0)) return null;
    const message = response.replayMessages[0];
    if (message.role !== 'assistant' || message.redacted || message.signature || message.refusal
        || message.content != null && typeof message.content !== 'string') return null;
    const partialCall = message.function_call != null || Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
    if (!partialCall && (response.problems.length || message.content)) return null;
    const note = partialCall ? '本次回复达到长度上限，未生成完整的工具指令，这些指令没有执行。'
        : '本次回复达到长度上限，尚未生成正文。';
    const content = [message.content, note].filter(Boolean).join('\n');
    return { ...response, problems: [], replayMessages: [{ role: 'assistant', content }],
        blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: content, nativeRef: 'choices/0/finish_reason', native: content }] };
}

function invalidJson(value: string): boolean {
    try { JSON.parse(value); }
    catch (error) { if (error instanceof SyntaxError) return true; throw error; }
    return false;
}

function malformedChatCandidate(exchange: HistoryExchange) {
    const { response, results, sourceProtocol, sourceAttempt } = exchange;
    if (sourceProtocol !== 'compatible_chat' || sourceAttempt?.state !== 'committed' || sourceAttempt.toolsAuthorized !== false
        || response.complete !== true || response.canExecuteTools !== false || response.stop?.kind !== 'unknown'
        || !Array.isArray(response.stop.native) || response.stop.native.length !== 1 || response.stop.native[0] !== 'tool_calls'
        || !response.problems.length || response.problems.some(code => code !== 'E_TOOL_ARGUMENTS')
        || response.toolCalls.length || results.length
        || !Array.isArray(response.replayMessages) || response.replayMessages.length !== 1) return null;
    const message = objectValue(response.replayMessages[0]);
    if (!message || message.role !== 'assistant' || message.function_call != null || message.audio != null || message.refusal || message.redacted
        || message.redacted_reasoning || message.redacted_thinking || message.reasoning != null
        || message.reasoning_content != null && typeof message.reasoning_content !== 'string'
        || message.content != null && typeof message.content !== 'string'
        || !Array.isArray(message.tool_calls) || !message.tool_calls.length) return null;
    const visible = typeof message.content === 'string' ? message.content : '';
    if (response.blocks.length !== Number(visible.length > 0) || response.blocks.some(block => block.type !== 'text' || block.thought
        || block.candidateIndex !== 0 || block.index !== 0 || block.nativeRef !== 'choices/0/message/content'
        || block.text !== visible || block.native !== visible)) return null;

    const ids = new Set<string>();
    const nativeRefs = response.blocks.map(block => block.nativeRef);
    for (const [index, entry] of message.tool_calls.entries()) {
        const call = objectValue(entry);
        const fn = objectValue(call?.function);
        if (call?.type !== 'function' || typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id)
            || Object.keys(call).some(name => !['id', 'type', 'function', 'index'].includes(name))
            || call.index !== undefined && call.index !== index
            || typeof fn?.name !== 'string' || !fn.name.trim()
            || Object.keys(fn).some(name => !['name', 'arguments'].includes(name))
            || typeof fn.arguments !== 'string' || !invalidJson(fn.arguments)) return null;
        ids.add(call.id);
        nativeRefs.push(`choices/0/message/tool_calls/${index}/function/arguments`);
    }
    if (hasNativeEvidence([message, response.blocks], true)) return null;
    return { message, visible, nativeRefs };
}

function completeChatRaw(raw: RawProviderResponse | undefined): raw is RawProviderResponse {
    return raw?.httpStatus === 200 && !raw.parseError && (!raw.stream
        || raw.stream.protocol === 'compatible_chat' && raw.stream.complete === true);
}

export function needsMalformedChatHistoryRaw(exchange: HistoryExchange): boolean {
    if (!malformedChatCandidate(exchange)) return false;
    const raw = exchange.response.raw;
    return completeChatRaw(raw) && (raw.json === undefined || raw.stream !== undefined && raw.body === undefined)
        && Boolean(raw.rawRef?.artifactId && raw.rawRef.objectHash);
}

function unsignedChatWire(raw: RawProviderResponse): boolean {
    try {
        if (!raw.stream) {
            if (raw.body === undefined) return true;
            return canonicalJson(JSON.parse(raw.body)) === canonicalJson(raw.json);
        }
        if (typeof raw.body !== 'string') return false;
        let data: string[] = [];
        let events = 0;
        let done = false;
        for (const [, line, ending] of raw.body.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/gu)) {
            if (!ending) {
                if (line.trim() || data.length) return false;
                break;
            }
            if (/^data(?::|$)/u.test(line)) data.push(line.slice(5).replace(/^ /u, ''));
            else if (!line && data.length) {
                const payload = data.join('\n');
                data = [];
                events++;
                if (payload === '[DONE]') done = true;
                else {
                    const event = objectValue(JSON.parse(payload));
                    if (!event || hasNativeEvidence(event, true)) return false;
                }
            }
        }
        return done && events === raw.stream.eventCount;
    } catch (error) {
        if (error instanceof SyntaxError) return false;
        throw error;
    }
}

export function malformedChatView(exchange: HistoryExchange): { response: NormalizedResponse; nativeRefs: string[] } | null {
    const candidate = malformedChatCandidate(exchange);
    if (!candidate) return null;
    const { message, visible, nativeRefs } = candidate;
    const { response } = exchange;
    const raw = response.raw;
    if (!completeChatRaw(raw) || !raw.json) return null;
    const choices = raw.json.choices;
    const choice = Array.isArray(choices) && choices.length === 1 ? objectValue(choices[0]) : null;
    const rawMessage = objectValue(choice?.message);
    if (!rawMessage || choice?.finish_reason !== 'tool_calls' || choice.index !== undefined && choice.index !== 0
        || (rawMessage !== message && canonicalJson(rawMessage) !== canonicalJson(message))
        || hasNativeEvidence(raw.json, true) || !unsignedChatWire(raw)) return null;
    const note = '本次回复中的工具调用参数不是有效的 JSON，工具未执行。';
    const content = visible ? `${visible}\n${note}` : note;
    return { response: { ...response, problems: [], replayMessages: [{ role: 'assistant', content }],
        blocks: [{ index: 0, candidateIndex: 0, type: 'text', text: content, nativeRef: 'choices/0/finish_reason', native: content }] }, nativeRefs };
}
