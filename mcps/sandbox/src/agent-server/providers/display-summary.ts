import type { JsonObject } from '../protocol.js';
import { arrayObjects, objectValue, stringValue } from './assemble.js';
import type { RawProviderResponse } from './types.js';

export const SUMMARY_LENGTH = 32 * 1024;
export const SUMMARY_END = '…（其余公开摘要已省略）';

export function compatibleThought(value: JsonObject | null): string | null {
    if (value?.redacted === true || value?.type === 'redacted_thinking' || value?.type === 'redacted_reasoning') return null;
    return stringValue(value?.reasoning_content);
}

export function publicSummary(raw: RawProviderResponse, protocol: 'compatible_chat' | 'anthropic' | 'openai_responses'): { displayThought?: string } {
    if (raw.stream || raw.httpStatus < 200 || raw.httpStatus >= 300 || raw.parseError || !raw.json) return {};
    const text: string[] = [];
    if (protocol === 'compatible_chat') {
        const choices = arrayObjects(raw.json.choices);
        const message = choices.length === 1 ? objectValue(choices[0].message) : null;
        if (message?.role === 'assistant') text.push(compatibleThought(message) ?? '');
    } else if (protocol === 'anthropic') {
        for (const block of arrayObjects(raw.json.content)) {
            if (block.type === 'thinking' && block.redacted !== true && typeof block.thinking === 'string') text.push(block.thinking);
        }
    } else {
        for (const item of arrayObjects(raw.json.output)) {
            if (item.type !== 'reasoning' || item.redacted === true) continue;
            for (const summary of arrayObjects(item.summary)) {
                if (summary.type === 'summary_text' && summary.redacted !== true && typeof summary.text === 'string') text.push(summary.text);
            }
        }
    }
    const display = text.join('\n').trim();
    if (!display) return {};
    return { displayThought: display.length <= SUMMARY_LENGTH ? display
        : display.slice(0, SUMMARY_LENGTH).replace(/[\uD800-\uDBFF]$/, '') + SUMMARY_END };
}
