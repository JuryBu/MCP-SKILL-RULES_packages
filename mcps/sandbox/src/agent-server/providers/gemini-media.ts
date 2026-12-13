import { objectValue } from './assemble.js';

interface MediaRecord {
    candidate: number;
    part: unknown;
}

export function pairedMediaRecords(records: MediaRecord[]): Set<number> {
    const matched = new Set<number>();
    const pending = new Map<string, number>();
    const seen = new Set<string>();
    for (const [index, record] of records.entries()) {
        const part = objectValue(record.part);
        if (!part || !Number.isSafeInteger(record.candidate) || record.candidate < 0) continue;
        const keys = Object.keys(part).filter(key => key !== 'thoughtSignature' && key !== 'thought_signature' && key !== 'thought');
        if (keys.length !== 1 || !['toolCall', 'toolResponse', 'tool_call', 'tool_response'].includes(keys[0])) continue;
        const item = objectValue(part[keys[0]]);
        if (!item || (item.toolType ?? item.tool_type) !== 'MEDIA_PROCESSING') continue;
        if (item.id !== undefined && (typeof item.id !== 'string' || !item.id.trim())) continue;
        const key = record.candidate + ':' + (item.id ?? '');
        if (keys[0] === 'toolCall' || keys[0] === 'tool_call') {
            if (pending.has(key) || (item.id && seen.has(key))) continue;
            pending.set(key, index);
            seen.add(key);
        } else {
            const start = pending.get(key);
            if (start === undefined) continue;
            pending.delete(key);
            matched.add(start);
            matched.add(index);
        }
    }
    return matched;
}
