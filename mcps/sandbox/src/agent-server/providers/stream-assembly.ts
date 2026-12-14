import type { JsonObject, JsonValue } from '../protocol.js';
import { arrayObjects, objectValue, stringValue } from './assemble.js';
import type { ProviderDisplayDelta, ProviderProtocol } from './types.js';
import { compatibleThought } from './display-summary.js';

function isStreamIndex(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 4096;
}

function streamIndex(value: unknown): number {
    if (!isStreamIndex(value)) throw new Error('Invalid stream index');
    return value;
}

function appendFields(target: JsonObject, delta: JsonObject, append: string[]): void {
    for (const [name, value] of Object.entries(delta)) {
        if (append.includes(name) && typeof value === 'string') target[name] = String(target[name] ?? '') + value;
        else if (value !== null || target[name] === undefined) target[name] = value;
    }
}

export interface ProviderStreamDelta extends ProviderDisplayDelta {
    semantic?: boolean;
    keepAliveOnly?: boolean;
}

function displayDelta(textDelta = '', thoughtDelta = '', semantic = false): ProviderStreamDelta {
    const hasSemantic = semantic || Boolean(textDelta) || Boolean(thoughtDelta);
    return {
        ...(textDelta ? { textDelta } : {}),
        ...(thoughtDelta ? { thoughtDelta } : {}),
        ...(hasSemantic ? { semantic: true } : {}),
    };
}

function hasNonEmptyString(value: unknown): boolean {
    return typeof value === 'string' && value.length > 0;
}

function hasChatToolDelta(value: unknown): boolean {
    for (const item of arrayObjects(value)) {
        if (hasNonEmptyString(item.id) || hasNonEmptyString(item.name)) return true;
        const fn = objectValue(item.function);
        if (fn && (hasNonEmptyString(fn.name) || hasNonEmptyString(fn.arguments))) return true;
    }
    return false;
}

function hasChatFunctionCallDelta(value: unknown): boolean {
    const fn = objectValue(value);
    return Boolean(fn && (hasNonEmptyString(fn.name) || hasNonEmptyString(fn.arguments)));
}

function hasChatFullMessageContent(message: JsonObject | undefined): boolean {
    if (!message) return false;
    if (hasNonEmptyString(message.content) || hasNonEmptyString(message.refusal)
        || hasNonEmptyString(message.reasoning_content) || hasNonEmptyString(message.reasoning)) return true;
    if (Array.isArray(message.content) && message.content.length > 0) return true;
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return true;
    if (hasChatFunctionCallDelta(message.function_call)) return true;
    return false;
}

function hasGeminiSemanticPart(part: JsonObject): boolean {
    return Boolean(
        objectValue(part.functionCall)
        || objectValue(part.functionResponse)
        || objectValue(part.inlineData)
        || objectValue(part.fileData)
        || objectValue(part.toolCall)
        || objectValue(part.toolResponse)
        || objectValue(part.executableCode)
        || objectValue(part.codeExecutionResult),
    );
}


export class ProviderStreamAssembly {
    data: JsonObject = {};
    eventCount = 0;
    terminal = false;
    failed = false;
    private unsupportedDelta = false;
    private readonly argumentDeltas = new Map<number, string>();
    private readonly displayedThoughts = new Map<string, string>();
    private lastSummarySequence = -1;

    constructor(readonly protocol: ProviderProtocol) {}

    get responseId(): string | null { return stringValue(this.data.id ?? this.data.responseId); }

    get complete(): boolean {
        if (this.failed || this.unsupportedDelta) return false;
        if (this.protocol !== 'gemini') return this.terminal;
        const candidates = arrayObjects(this.data.candidates);
        return Boolean(objectValue(this.data.promptFeedback)?.blockReason)
            || candidates.length > 0 && candidates.every(candidate => typeof candidate.finishReason === 'string');
    }

    accept(eventType: string, event: JsonObject | null): ProviderStreamDelta {
        this.eventCount++;
        if (!event) {
            if (eventType !== '[DONE]' || !['compatible_chat', 'progrok'].includes(this.protocol)) throw new Error('Unexpected stream terminator');
            this.terminal = true;
            return displayDelta('', '', true);
        }
        const data = structuredClone(event);
        if (data.error || eventType === 'error') {
            this.failed = true;
            this.data.error = data.error ?? data;
            for (const field of ['usage', 'usageMetadata']) if (data[field] !== undefined) this.data[field] = data[field];
            return {};
        }
        let delta: ProviderStreamDelta;
        if (this.protocol === 'anthropic') delta = this.anthropic(eventType, data);
        else if (this.protocol === 'openai_responses') delta = this.responses(eventType, data);
        else if (this.protocol === 'gemini') delta = this.gemini(data);
        else delta = this.chat(data);
        if (!delta.semantic && !delta.textDelta && !delta.thoughtDelta
            && (eventType === 'ping' || stringValue(data.type) === 'ping')) {
            return { keepAliveOnly: true };
        }
        return delta;
    }

    private thoughtPart(key: string, value: unknown, incremental = false): string {
        if (typeof value !== 'string' || !value) return '';
        const shown = this.displayedThoughts.get(key) ?? '';
        if (incremental) {
            this.displayedThoughts.set(key, shown + value);
            return value;
        }
        if (!value.startsWith(shown)) return '';
        this.displayedThoughts.set(key, value);
        return value.slice(shown.length);
    }

    private chat(data: JsonObject): ProviderStreamDelta {
        if (stringValue(data.type) === 'ping' && !Array.isArray(data.choices) && data.usage === undefined) {
            return { keepAliveOnly: true };
        }
        for (const [name, value] of Object.entries(data)) if (name !== 'choices') this.data[name] = value;
        const choices = (this.data.choices ??= []) as JsonValue[];
        let text = '';
        let thought = '';
        let semantic = false;
        for (const choice of arrayObjects(data.choices)) {
            const index = streamIndex(choice.index);
            const accumulated: JsonObject = objectValue(choices[index]) ?? { index, message: { role: 'assistant', content: null }, finish_reason: null };
            choices[index] = accumulated;
            const message = objectValue(accumulated.message)!;
            const delta = objectValue(choice.delta);
            const fullMessage = objectValue(choice.message);
            if (fullMessage) {
                accumulated.message = fullMessage;
                if (hasChatFullMessageContent(fullMessage)) semantic = true;
            }
            if (delta) {
                for (const [name, value] of Object.entries(delta)) {
                    if (name === 'tool_calls') {
                        if (hasChatToolDelta(value)) semantic = true;
                        const tools = (message.tool_calls ??= []) as JsonValue[];
                        for (const item of arrayObjects(value)) {
                            const toolIndex = streamIndex(item.index);
                            const tool = objectValue(tools[toolIndex]) ?? {};
                            tools[toolIndex] = tool;
                            for (const [field, fieldValue] of Object.entries(item)) if (!['index', 'function'].includes(field)) tool[field] = fieldValue;
                            if (objectValue(item.function)) {
                                const fn = objectValue(tool.function) ?? {};
                                tool.function = fn;
                                appendFields(fn, item.function as JsonObject, ['arguments']);
                            }
                        }
                    } else if (name === 'function_call' && objectValue(value)) {
                        if (hasChatFunctionCallDelta(value)) semantic = true;
                        const fn = objectValue(message.function_call) ?? {};
                        appendFields(fn, value as JsonObject, ['arguments']);
                        message.function_call = fn;
                    } else if (['content', 'refusal', 'reasoning_content', 'reasoning'].includes(name) && typeof value === 'string') {
                        message[name] = String(message[name] ?? '') + value;
                        if (name === 'content') text += value;
                        if (value.length > 0) semantic = true;
                    } else if (name === 'content' && Array.isArray(value)) {
                        if (value.length > 0) semantic = true;
                        message.content = [...(Array.isArray(message.content) ? message.content : []), ...value];
                    } else if (name === 'audio' && objectValue(value)) {
                        const audioDelta = value as JsonObject;
                        if (hasNonEmptyString(audioDelta.data) || hasNonEmptyString(audioDelta.transcript)) semantic = true;
                        const audio = objectValue(message.audio) ?? {};
                        appendFields(audio, audioDelta, ['data', 'transcript']);
                        message.audio = audio;
                    } else if (Array.isArray(value)) message[name] = [...(Array.isArray(message[name]) ? message[name] as JsonValue[] : []), ...value];
                    else if (value !== null || message[name] === undefined) message[name] = value;
                }
            }
            const thoughtKey = String(index);
            thought += this.thoughtPart(thoughtKey, compatibleThought(delta), true);
            thought += this.thoughtPart(thoughtKey, compatibleThought(fullMessage));
            for (const [name, value] of Object.entries(choice)) if (!['delta', 'message', 'index'].includes(name) && value !== null) accumulated[name] = value;
            if (hasNonEmptyString(choice.finish_reason)) semantic = true;
        }
        return displayDelta(text, thought, semantic);
    }

    private anthropic(eventType: string, data: JsonObject): ProviderStreamDelta {
        const type = stringValue(data.type) ?? eventType;
        if (type === 'ping') return { keepAliveOnly: true };
        if (type === 'message_start') this.data = objectValue(data.message) ?? {};
        else if (type === 'content_block_start') {
            const content = (this.data.content ??= []) as JsonValue[];
            const index = streamIndex(data.index);
            content[index] = data.content_block ?? {};
            const block = objectValue(data.content_block);
            if (block?.type === 'thinking') return displayDelta('', this.thoughtPart(String(index), block.thinking));
            if (block?.type === 'tool_use' || block?.type === 'server_tool_use') return displayDelta('', '', true);
            if (block?.type === 'text' && hasNonEmptyString(block.text)) return displayDelta('', '', true);
        } else if (type === 'content_block_delta') {
            const index = streamIndex(data.index);
            const content = this.data.content as JsonValue[];
            const block = objectValue(content?.[index]);
            const delta = objectValue(data.delta);
            if (!block || !delta) throw new Error('Content delta without block');
            if (delta.type === 'text_delta' && typeof delta.text === 'string') {
                block.text = String(block.text ?? '') + delta.text;
                return block.type === 'text' ? displayDelta(delta.text) : (delta.text.length > 0 ? displayDelta('', '', true) : {});
            }
            if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
                block.thinking = String(block.thinking ?? '') + delta.thinking;
                return block.type === 'thinking'
                    ? displayDelta('', this.thoughtPart(String(index), delta.thinking, true))
                    : (delta.thinking.length > 0 ? displayDelta('', '', true) : {});
            }
            else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
                block.signature = String(block.signature ?? '') + delta.signature;
                return delta.signature.length > 0 ? displayDelta('', '', true) : {};
            }
            else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
                this.argumentDeltas.set(index, (this.argumentDeltas.get(index) ?? '') + delta.partial_json);
                return delta.partial_json.length > 0 ? displayDelta('', '', true) : {};
            } else if (delta.type === 'citations_delta' && objectValue(delta.citation)) {
                block.citations = [...(Array.isArray(block.citations) ? block.citations : []), delta.citation!];
                return displayDelta('', '', true);
            } else if (delta.type !== 'thinking_delta') {
                block.unhandled_deltas = [...(Array.isArray(block.unhandled_deltas) ? block.unhandled_deltas : []), delta];
                this.unsupportedDelta = true;
            }
        } else if (type === 'content_block_stop') {
            const index = streamIndex(data.index);
            if (this.argumentDeltas.has(index)) {
                const block = objectValue((this.data.content as JsonValue[])?.[index]);
                if (!block) throw new Error('Tool stop without block');
                block.input = JSON.parse(this.argumentDeltas.get(index)!);
            }
        } else if (type === 'message_delta') {
            const delta = objectValue(data.delta);
            Object.assign(this.data, delta ?? {});
            if (objectValue(data.usage)) this.data.usage = { ...(objectValue(this.data.usage) ?? {}), ...data.usage as JsonObject };
            if (hasNonEmptyString(delta?.stop_reason)) return displayDelta('', '', true);
        } else if (type === 'message_stop') {
            this.terminal = true;
            return displayDelta('', '', true);
        }
        return {};
    }

    private responseItemThought(value: JsonValue | undefined, outputIndex: number): string {
        const item = objectValue(value);
        if (item?.type !== 'reasoning' || !Array.isArray(item.summary)) return '';
        return item.summary.map((value, summaryIndex) => {
            const part = objectValue(value);
            return part?.type === 'summary_text' ? this.thoughtPart(`${outputIndex}:${summaryIndex}`, part.text) : '';
        }).join('');
    }

    private responses(eventType: string, data: JsonObject): ProviderStreamDelta {
        const type = stringValue(data.type) ?? eventType;
        if (type === 'ping' && !objectValue(data.response) && data.output_index === undefined) {
            return { keepAliveOnly: true };
        }
        if (objectValue(data.response)) {
            this.data = data.response as JsonObject;
            if (['response.completed', 'response.failed', 'response.incomplete'].includes(type)) this.terminal = true;
            const thought = this.terminal && Array.isArray(this.data.output)
                ? this.data.output.map((item, index) => this.responseItemThought(item, index)).join('') : '';
            return this.terminal ? displayDelta('', thought, type === 'response.completed' || type === 'response.incomplete') : {};
        }
        const output = (this.data.output ??= []) as JsonValue[];
        if (['response.output_item.added', 'response.output_item.done'].includes(type)) {
            const index = streamIndex(data.output_index);
            output[index] = data.item ?? {};
            const item = objectValue(data.item);
            const isToolItem = item?.type === 'function_call' || item?.type === 'custom_tool_call'
                || item?.type === 'mcp_call' || item?.type === 'image_generation_call';
            const isDoneContent = type === 'response.output_item.done'
                && Boolean(item && (isToolItem || (Array.isArray(item.content) && item.content.length > 0)));
            return displayDelta('', this.responseItemThought(data.item, index), isToolItem || isDoneContent);
        }
        if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_summary_text.done'
            || type === 'response.reasoning_summary_part.added' || type === 'response.reasoning_summary_part.done') {
            if (!isStreamIndex(data.output_index) || !isStreamIndex(data.summary_index)) return {};
            const item = objectValue(output[data.output_index]);
            if (item && (item.type !== 'reasoning' || typeof item.id === 'string' && typeof data.item_id === 'string' && item.id !== data.item_id)) return {};
            const key = `${data.output_index}:${data.summary_index}`;
            if (type === 'response.reasoning_summary_text.delta') {
                if (typeof data.delta !== 'string') return {};
                if (typeof data.sequence_number === 'number' && Number.isSafeInteger(data.sequence_number)) {
                    if (data.sequence_number <= this.lastSummarySequence) return {};
                    this.lastSummarySequence = data.sequence_number;
                }
                return displayDelta('', this.thoughtPart(key, data.delta, true));
            }
            if (type === 'response.reasoning_summary_text.done') return displayDelta('', this.thoughtPart(key, data.text));
            const part = objectValue(data.part);
            return part?.type === 'summary_text' ? displayDelta('', this.thoughtPart(key, part.text)) : {};
        }
        if (data.output_index === undefined) return {};
        const index = streamIndex(data.output_index);
        const item = objectValue(output[index]);
        if (!item) throw new Error('Response delta without item');
        if (['response.content_part.added', 'response.content_part.done'].includes(type)) {
            const content = (item.content ??= []) as JsonValue[];
            content[streamIndex(data.content_index)] = data.part ?? {};
            const part = objectValue(data.part);
            if (type === 'response.content_part.done' && (hasNonEmptyString(part?.text) || hasNonEmptyString(part?.refusal))) {
                return displayDelta('', '', true);
            }
        } else if (['response.output_text.delta', 'response.refusal.delta'].includes(type) && typeof data.delta === 'string') {
            const content = (item.content ??= []) as JsonValue[];
            const partIndex = streamIndex(data.content_index);
            const refusal = type === 'response.refusal.delta';
            const part = objectValue(content[partIndex]) ?? { type: refusal ? 'refusal' : 'output_text' };
            content[partIndex] = part;
            const field = refusal ? 'refusal' : 'text';
            part[field] = String(part[field] ?? '') + data.delta;
            return item.type === 'reasoning'
                ? (data.delta.length > 0 ? displayDelta('', '', true) : {})
                : displayDelta(data.delta);
        } else if (type === 'response.function_call_arguments.delta' && typeof data.delta === 'string') {
            item.arguments = String(item.arguments ?? '') + data.delta;
            return data.delta.length > 0 ? displayDelta('', '', true) : {};
        } else if (type === 'response.function_call_arguments.done') {
            return displayDelta('', '', true);
        } else if ((type === 'response.output_text.done' && hasNonEmptyString(data.text))
            || (type === 'response.refusal.done' && hasNonEmptyString(data.refusal))) {
            return displayDelta('', '', true);
        }
        return {};
    }

    private gemini(data: JsonObject): ProviderStreamDelta {
        if (stringValue(data.type) === 'ping' && !Array.isArray(data.candidates)
            && !objectValue(data.promptFeedback) && data.usageMetadata === undefined) {
            return { keepAliveOnly: true };
        }
        for (const [name, value] of Object.entries(data)) if (name !== 'candidates') this.data[name] = value;
        const candidates = (this.data.candidates ??= []) as JsonValue[];
        let text = '';
        let thought = '';
        let semantic = Boolean(objectValue(data.promptFeedback)?.blockReason);
        for (const [position, candidate] of arrayObjects(data.candidates).entries()) {
            const index = streamIndex(candidate.index ?? position);
            const accumulated: JsonObject = objectValue(candidates[index]) ?? { index };
            candidates[index] = accumulated;
            const incoming = objectValue(candidate.content);
            if (incoming) {
                const content = objectValue(accumulated.content) ?? { role: 'model', parts: [] };
                for (const [name, value] of Object.entries(incoming)) if (name !== 'parts') content[name] = value;
                if (incoming.parts !== undefined && !Array.isArray(incoming.parts)) throw new Error('Invalid Gemini stream parts');
                content.parts = [...(Array.isArray(content.parts) ? content.parts : []), ...(incoming.parts as JsonValue[] ?? [])];
                accumulated.content = content;
                for (const part of arrayObjects(incoming.parts)) {
                    if (hasGeminiSemanticPart(part)) semantic = true;
                    if (typeof part.text !== 'string') continue;
                    if (part.thought === true) thought += part.text;
                    else text += part.text;
                }
            }
            for (const [name, value] of Object.entries(candidate)) if (name !== 'content') accumulated[name] = value;
            if (hasNonEmptyString(candidate.finishReason)) semantic = true;
        }
        return displayDelta(text, thought, semantic);
    }
}
