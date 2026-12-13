import { terminalSafeText } from './renderer.js';
import { THOUGHT_BLOCK_END, THOUGHT_STREAM_START } from './markdown-render.js';

export const MAX_PARTIAL_ANSWER_BYTES = 128 * 1024;
export const MAX_PARTIAL_SEGMENT_BYTES = 64 * 1024;
export const MAX_PARTIAL_THOUGHT_BYTES = 32 * 1024;
export const MAX_PARTIAL_SEGMENTS = 4;
export type PartialAnswerState = 'receiving' | 'previous' | 'stopping' | 'cancelled' | 'failed' | 'unknown' | 'paused' | 'awaiting_final';
interface PartialSegment {
    actionId: string;
    attemptId: string;
    ordinal: number;
    seq: number;
    text: string;
    thought: string;
    bytes: number;
    receivedAt?: string;
    truncated: boolean;
    thoughtTruncated: boolean;
    state: PartialAnswerState;
}

const stateLabels: Record<PartialAnswerState, string> = {
    receiving: '正在接收', previous: '已切换到下一次响应', stopping: '正在停止，保留已接片段', cancelled: '已取消，保留已接片段',
    failed: '执行失败，保留已接片段', unknown: '结果待核实，保留已接片段', paused: '已暂停，保留已接片段', awaiting_final: '等待正式回答',
};

function clampTailUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
    const combined = Buffer.from(value, 'utf8');
    if (combined.length <= maxBytes) return { text: value, truncated: false };
    return {
        text: combined.subarray(Math.max(0, combined.length - maxBytes)).toString('utf8').replace(/^\uFFFD/, ''),
        truncated: true,
    };
}

export class PartialAnswerBuffer {
    readonly segments: PartialSegment[] = [];
    private readonly attempts = new Set<string>();
    private count = 0;
    private cachedLines?: string[];
    constructor(readonly conversationId: string, readonly runId: string) {}

    get current(): PartialSegment | undefined { return this.segments.at(-1); }
    get retainedBytes(): number { return this.segments.reduce((sum, segment) => sum + segment.bytes, 0); }
    get caption(): string {
        if (!this.current) return '';
        const thinkingOnly = Boolean(this.current.thought && !this.current.text && this.current.state === 'receiving');
        return `临时回答 · 响应${this.current.ordinal} · ${thinkingOnly ? '正在思考' : stateLabels[this.current.state]}`;
    }

    append(payload: Record<string, unknown>): boolean {
        const partial = payload.partial && typeof payload.partial === 'object' ? payload.partial as Record<string, unknown> : {};
        const hasText = typeof partial.textDelta === 'string';
        const hasThought = typeof partial.thoughtDelta === 'string';
        if (typeof payload.actionId !== 'string' || !payload.actionId || payload.actionId.length > 512
            || typeof payload.attemptId !== 'string' || !payload.attemptId || payload.attemptId.length > 512
            || !Number.isSafeInteger(partial.seq) || Number(partial.seq) < 0 || (!hasText && !hasThought)) return false;
        const key = JSON.stringify([payload.actionId, payload.attemptId]);
        let segment = this.current;
        if (!segment || segment.actionId !== payload.actionId || segment.attemptId !== payload.attemptId) {
            if (this.attempts.has(key)) return false;
            if (segment) segment.state = 'previous';
            this.attempts.add(key);
            while (this.attempts.size > 256) this.attempts.delete(this.attempts.values().next().value!);
            segment = { actionId: payload.actionId, attemptId: payload.attemptId, ordinal: ++this.count,
                seq: -1, text: '', thought: '', bytes: 0, truncated: false, thoughtTruncated: false, state: 'receiving' };
            this.segments.push(segment);
        }
        if (Number(partial.seq) <= segment.seq) return false;
        segment.seq = Number(partial.seq);
        segment.receivedAt = typeof partial.receivedAt === 'string' ? partial.receivedAt : undefined;
        if (hasThought && partial.thoughtDelta) {
            const nextThought = clampTailUtf8(segment.thought + String(partial.thoughtDelta), MAX_PARTIAL_THOUGHT_BYTES);
            segment.thoughtTruncated ||= nextThought.truncated;
            segment.thought = nextThought.text;
        }
        if (hasText && partial.textDelta) {
            const thoughtBytes = Buffer.byteLength(segment.thought, 'utf8');
            const textBudget = Math.max(4096, MAX_PARTIAL_SEGMENT_BYTES - thoughtBytes);
            const nextText = clampTailUtf8(segment.text + String(partial.textDelta), textBudget);
            segment.truncated ||= nextText.truncated;
            segment.text = nextText.text;
        }
        // Enforce per-segment total hard cap
        let totalBytes = Buffer.byteLength(segment.text, 'utf8') + Buffer.byteLength(segment.thought, 'utf8');
        if (totalBytes > MAX_PARTIAL_SEGMENT_BYTES && segment.thought) {
            const remain = Math.max(0, MAX_PARTIAL_SEGMENT_BYTES - Buffer.byteLength(segment.text, 'utf8'));
            const trimmedThought = clampTailUtf8(segment.thought, remain);
            segment.thought = trimmedThought.text;
            segment.thoughtTruncated ||= trimmedThought.truncated;
            totalBytes = Buffer.byteLength(segment.text, 'utf8') + Buffer.byteLength(segment.thought, 'utf8');
        }
        segment.bytes = totalBytes;
        while (this.segments.length > MAX_PARTIAL_SEGMENTS || this.retainedBytes > MAX_PARTIAL_ANSWER_BYTES) this.segments.shift();
        this.cachedLines = undefined;
        return true;
    }

    mark(state: PartialAnswerState): void {
        if (this.current && this.current.state !== state) { this.current.state = state; this.cachedLines = undefined; }
    }

    lines(): string[] {
        this.cachedLines ??= this.segments.flatMap(segment => {
            const thinkingOnly = Boolean(segment.thought && !segment.text && segment.state === 'receiving');
            const header = `临时回答 · 响应${segment.ordinal} · ${thinkingOnly ? '正在思考' : stateLabels[segment.state]}`;
            const result: string[] = [header];
            if (segment.thought) {
                result.push(THOUGHT_STREAM_START);
                if (segment.thoughtTruncated) result.push('[较早思考片段已省略，仅显示最近思考]');
                result.push(...terminalSafeText(segment.thought).split('\n'));
                result.push(THOUGHT_BLOCK_END);
            }
            if (segment.truncated) result.push('[较早片段已超出前台保留范围，仅显示最近片段]');
            if (segment.text || !segment.thought) result.push(...terminalSafeText(segment.text).split('\n'));
            result.push('');
            return result;
        });
        return this.cachedLines;
    }
}
