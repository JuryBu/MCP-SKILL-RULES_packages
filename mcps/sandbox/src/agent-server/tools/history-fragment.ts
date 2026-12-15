import { createHash } from 'node:crypto';
import { canonicalJsonByteChunks } from '../media/payload-codec.js';
import { measureCanonicalJsonBytes } from '../media/temporary-budget.js';
import { AgentFault } from '../protocol.js';
import { MAX_CONTEXT_SUMMARY_NODE_BYTES } from '../storage/context-transactions.js';

export function isUtf8Continuation(byte: number): boolean {
    return (byte & 0xc0) === 0x80;
}

export function artifactHistoryWindowBytes(maxBytes: number): number {
    const maxSkippedLeadingBytes = 3;
    const base64AndTextBytesPerTriple = 7;
    return Math.floor((maxBytes + maxSkippedLeadingBytes) * 3 / base64AndTextBytesPerTriple) + maxSkippedLeadingBytes;
}

export function summaryHistoryWindow(node: unknown, offset: number, windowBytes: number) {
    const checksum = createHash('sha256');
    const bytes = Buffer.allocUnsafe(windowBytes);
    let totalBytes = 0;
    let copied = 0;
    for (const chunk of canonicalJsonByteChunks(node, { maxBytes: MAX_CONTEXT_SUMMARY_NODE_BYTES })) {
        checksum.update(chunk);
        const start = Math.max(0, offset - totalBytes);
        const end = Math.min(chunk.length, start + bytes.length - copied);
        if (start < end) copied += chunk.copy(bytes, copied, start, end);
        totalBytes += chunk.length;
    }
    return { bytes: bytes.subarray(0, copied), totalBytes, payloadHash: checksum.digest('hex') };
}

function utf8PrefixEnd(bytes: Buffer, end: number): number {
    while (end > 0 && end < bytes.length && isUtf8Continuation(bytes[end])) end--;
    return end;
}

function completeUtf8End(bytes: Buffer): number {
    let lead = bytes.length - 1;
    while (lead >= 0 && isUtf8Continuation(bytes[lead])) lead--;
    if (lead < 0) return 0;
    const first = bytes[lead];
    const width = first < 0x80 ? 1 : (first & 0xe0) === 0xc0 ? 2 : (first & 0xf0) === 0xe0 ? 3 : 4;
    return lead + width <= bytes.length ? bytes.length : lead;
}

function historyReplyTooLarge(maxBytes: number, requiredBytes: number): never {
    throw new AgentFault('FRAME_TOO_LARGE', '最小历史分片及其元数据超过 maxBytes', { maxBytes, requiredBytes });
}

export function fitHistoryFragment<Metadata extends object, Fields extends object>(
    bytes: Buffer, endOfSource: boolean, maxBytes: number, metadata: Metadata, buildFields: (end: number, replyBudget: number) => Fields,
): Metadata & Fields {
    const sharedBytes = measureCanonicalJsonBytes(metadata) - 1;
    const candidate = (end: number, replyBudget = maxBytes) => {
        const fields = buildFields(end, replyBudget);
        return { fields, size: sharedBytes + Buffer.byteLength(JSON.stringify(fields)) };
    };
    const retryBudget = (end: number, size: number): number => {
        if (!Number.isFinite(size)) return size;
        let requiredBytes = size;
        for (;;) {
            const retrySize = candidate(end, requiredBytes).size;
            if (retrySize <= requiredBytes) return requiredBytes;
            requiredBytes = retrySize;
        }
    };
    let completeSize = Number.POSITIVE_INFINITY;
    if (endOfSource) {
        const complete = candidate(bytes.length);
        if (complete.size <= maxBytes) return { ...metadata, ...complete.fields };
        completeSize = complete.size;
    }

    let firstEnd = 1;
    while (firstEnd < bytes.length && isUtf8Continuation(bytes[firstEnd])) firstEnd++;
    let high = endOfSource ? utf8PrefixEnd(bytes, bytes.length - 1) : completeUtf8End(bytes);
    if (firstEnd > high) {
        if (endOfSource) historyReplyTooLarge(maxBytes, retryBudget(bytes.length, completeSize));
        throw new AgentFault('SOURCE_GAP', '历史分片没有可安全续读的 UTF-8 字节');
    }
    let best = candidate(firstEnd);
    if (best.size > maxBytes) historyReplyTooLarge(maxBytes,
        Math.min(retryBudget(bytes.length, completeSize), retryBudget(firstEnd, best.size)));

    let low = firstEnd;
    while (low < high) {
        const middle = low + Math.ceil((high - low) / 2);
        const current = candidate(utf8PrefixEnd(bytes, middle));
        if (current.size <= maxBytes) {
            low = middle;
            best = current;
        } else {
            high = middle - 1;
        }
    }
    return { ...metadata, ...best.fields };
}
