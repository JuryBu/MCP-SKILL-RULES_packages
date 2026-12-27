import { canonicalJson } from '../protocol.js';
import type { SourceSpan } from './contracts.js';

type Target = { text: string; span: SourceSpan; sourceRoundId: string };
type ReadPage = { identity: string; withoutContent: string };

function parseRead(part: Target): ReadPage | undefined {
    const { span, text } = part;
    if (span.blockId !== 'result' || span.purpose !== 'target' || span.startByte !== 0
        || span.sha256 !== span.blockHash || span.endByte < 512 || span.endByte !== Buffer.byteLength(text)) return;
    let call;
    try { call = JSON.parse(text); } catch { return; }
    if (call?.name !== 'read_file' || call.isError !== false || typeof call.callId !== 'string' || !call.callId
        || call.result?.ok !== true || call.result.disposition !== 'completed') return;
    const data = call.result.data;
    if (data?.exists !== true || typeof data.path !== 'string' || !data.path || typeof data.content !== 'string'
        || typeof data.expectedVersion !== 'string' || !data.expectedVersion || data.expectedVersion !== data.version?.versionToken
        || !Number.isSafeInteger(data.offset) || data.offset < 0 || !Number.isSafeInteger(data.bytesRead) || data.bytesRead <= 0
        || Buffer.byteLength(data.content) < 512 || canonicalJson(call) !== text) return;
    const { callId, ...record } = call;
    const identity = canonicalJson([part.sourceRoundId, record]);
    delete data.content;
    return { identity, withoutContent: canonicalJson(call) };
}

export function createReadPageProjection() {
    const pages = new WeakMap<Target, ReadPage | null>();
    return (parts: Target[]) => {
        const first = new Map<string, Target>();
        return parts.map(part => {
            if (!pages.has(part)) pages.set(part, parseRead(part) ?? null);
            const entry = pages.get(part);
            if (!entry) return part;
            const source = first.get(entry.identity);
            if (!source) {
                first.set(entry.identity, part);
                return part;
            }
            return { ...part, text: entry.withoutContent, sameContentAs: {
                itemId: source.span.itemId, blockId: source.span.blockId,
            } };
        });
    };
}
